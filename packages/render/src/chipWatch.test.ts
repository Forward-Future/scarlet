import { mkdtemp, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Project, type Timeline } from "@scarlet/timeline";
import { chipWatch, processorSeconds, watchGraphicsChip } from "./chipWatch.js";
import { resolveVideoEncoder } from "./encoder.js";
import * as exec from "./exec.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { makeProxy } from "./proxy.js";
import { renderFullCached, renderPlaybackSegment } from "./segments.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, stat: vi.fn(fs.stat) };
});

let dir: string;
let tools = 0;
const everyMs = chipWatch.everyMs;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-chip-"));
  chipWatch.everyMs = 300;
});
/** The time a chip that got stuck is left alone is over. */
const rested = () => { chipWatch.restUntil = 0; chipWatch.encodersRestUntil.clear(); };
beforeEach(rested);
afterAll(async () => {
  chipWatch.everyMs = everyMs;
  await rm(dir, { recursive: true, force: true });
});

/** A real process in FFmpeg's place that runs `script`. It ends by itself, badly, in case nothing stops it. */
async function tool(script: string): Promise<string> {
  const file = join(dir, `tool-${tools++}`);
  await writeFile(file, `#!${process.execPath}\nsetTimeout(() => process.exit(9), 60_000);\nconst say = seconds => console.log("out_time=00:00:0" + seconds);\n${script}\n`, { mode: 0o755 });
  return file;
}
/** What FFmpeg 8 does while the chip doesn't answer: it repeats its last report twice a second, and waits. */
const STUCK = "say(1); setInterval(() => say(1), 500);";
/** What a crashing driver does to it. */
const CRASHED = "process.kill(process.pid, 'SIGSEGV');";

describe.skipIf(process.platform === "win32")("a graphics chip that stops answering", () => {
  it("ends the run it holds up, whichever half of the work the chip has", async () => {
    const ffmpegPath = await tool(STUCK);
    for (const args of [["-hwaccel", "videotoolbox", "-i", "a.mp4", "-c:v", "libx264", "b.mp4"], ["-i", "a.mp4", "-c:v", "h264_nvenc", "b.mp4"]]) {
      const failed = await exec.runFfmpeg(args, { ffmpegPath, onProgress: () => {} }).catch(e => e);
      expect(failed).toBeInstanceOf(exec.FfmpegError);
      expect(failed).toMatchObject({ stuck: true, started: true, killedBy: "SIGKILL" });
      expect(exec.failureReason(failed)).toBe("the graphics chip stopped answering");
    }
  });

  it.each([
    ["is still on its way to the first picture", "const end = Date.now() + 2000; while (Date.now() < end); process.exit(0);"],
    ["waits a while between pictures", "for (let i = 1; i < 7; i++) setTimeout(() => say(i), i * 300); setTimeout(() => process.exit(0), 2000);"],
  ])("leaves a run alone that %s", async (_, script) => {
    await expect(exec.runFfmpeg(["-hwaccel", "videotoolbox", "-i", "a.mp4", "b.mp4"], { ffmpegPath: await tool(script), onProgress: () => {} })).resolves.toBeDefined();
  });

  it("isn't what holds up a run without it, or one that waits for the pictures it is fed", async () => {
    const ffmpegPath = await tool("setTimeout(() => process.exit(0), 2000);");
    async function* slow() { await new Promise(done => setTimeout(done, 1500)); yield Buffer.alloc(1); }
    await Promise.all([
      exec.runFfmpeg(["-i", "a.mp4", "-c:v", "libx264", "b.mp4"], { ffmpegPath }),
      exec.runFfmpeg(["-i", "pipe:0", "-c:v", "h264_nvenc", "b.mp4"], { ffmpegPath, frames: slow() }),
    ]);
  });

  it("isn't what holds up a run whose recording is still on its way", async () => {
    // What a cloud folder shows of a recording it keeps online: its size, and nothing in it.
    const file = join(dir, "online.mp4"), args = ["-hwaccel", "videotoolbox", "-i", file, "-c:v", "h264_videotoolbox", "b.mp4"];
    await writeFile(file, "");
    await truncate(file, 1_000_000);
    await exec.runFfmpeg(args, { ffmpegPath: await tool("setTimeout(() => process.exit(0), 2000);") });
    await writeFile(file, Buffer.alloc(1_000_000, 1));
    await expect(exec.runFfmpeg(args, { ffmpegPath: await tool(STUCK) })).rejects.toMatchObject({ stuck: true });
  });

  it("is left alone for a while once it got stuck encoding, and another maker's isn't", async () => {
    const works = await tool("process.exit(0);"), sticks = await tool(STUCK);
    const encode = (encoder: string, ffmpegPath: string, ...read: string[]) => exec.runFfmpeg([...read, "-i", "a.mp4", "-c:v", encoder, "b.mp4"], { ffmpegPath });
    // Here the decoder may be what got stuck.
    await expect(encode("h264_nvenc", sticks, "-hwaccel", "cuda")).rejects.toMatchObject({ stuck: true });
    await encode("h264_nvenc", works);
    await expect(encode("h264_nvenc", sticks)).rejects.toMatchObject({ stuck: true });
    const { ffmpeg } = exec.spawnStats;
    for (const encoder of ["h264_nvenc", "hevc_nvenc"]) await expect(encode(encoder, works)).rejects.toMatchObject({ stuck: true, started: true, killedBy: "SIGKILL" });
    expect(exec.spawnStats.ffmpeg).toBe(ffmpeg);
    await encode("h264_qsv", works);
    rested();
    await encode("h264_nvenc", works);
  });

  it("goes on encoding when only one of its runs hangs", async () => {
    const encode = async (script: string) => exec.runFfmpeg(["-i", "a.mp4", "-c:v", "h264_nvenc", "b.mp4"], { ffmpegPath: await tool(script), onProgress: () => {} });
    const works = encode("for (let i = 1; i < 10; i++) setTimeout(() => say(i), i * 200); setTimeout(() => process.exit(0), 2000);");
    await expect(encode(STUCK)).rejects.toMatchObject({ stuck: true });
    await encode("process.exit(0);");
    await works;
  });

  it("is asked for a test frame again later when it got stuck over one", async () => {
    const answers = join(dir, "answers");
    const ffmpegPath = await tool(`if (require("node:fs").existsSync(${JSON.stringify(answers)})) process.exit(0);`);
    const listed = vi.spyOn(exec, "ffmpegEncoders").mockResolvedValue(new Set(["h264_videotoolbox"]));
    try {
      const said: string[] = [];
      const encoder = () => resolveVideoEncoder("videotoolbox", ffmpegPath, undefined, reason => said.push(reason));
      expect(await encoder()).toBe("libx264");
      expect(said).toEqual([expect.stringContaining("(the graphics chip stopped answering)")]);
      await writeFile(answers, "");
      expect(await encoder()).toBe("libx264");
      rested();
      expect(await encoder()).toBe("h264_videotoolbox");
    } finally { listed.mockRestore(); }
  });
});

describe("a run on the graphics chip", () => {
  /** Watch a run for ten minutes that uses `perMinute` seconds of a processor. How many minutes in it was called stuck, if it was. */
  async function watched(perMinute: number | undefined, passes?: (minute: number) => void, args: string[] = []) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    chipWatch.everyMs = 15_000;
    try {
      const began = performance.now();
      const minutes = () => (performance.now() - began) / 60_000;
      let stuck: number | undefined;
      const unwatch = watchGraphicsChip(1, args, () => 0, () => { stuck = minutes(); }, async () => perMinute === undefined ? undefined : 1 + minutes() * perMinute);
      for (let half = 0; half < 20 && stuck === undefined; half++) {
        passes?.(half / 2);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      unwatch();
      return stuck;
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); chipWatch.everyMs = 300; }
  }

  it("is called stuck once it stood still for a minute", async () => {
    expect(await watched(0.005)).toBe(1.25);
  });
  it("is never called stuck while it works, however slowly, or when the system doesn't say", async () => {
    expect(await watched(0.1)).toBeUndefined();
    expect(await watched(undefined)).toBeUndefined();
  });
  it("isn't called stuck for the time a computer slept", async () => {
    let asleep = 0;
    const slept = await watched(0.005, () => {
      const now = performance.now.bind(performance);
      if (!asleep) vi.spyOn(performance, "now").mockImplementation(() => now() + asleep);
      asleep += 3_600_000;
    });
    expect(slept).toBeUndefined();
  });
  it("isn't called stuck while the drive with its recording doesn't answer, and that drive is asked once", async () => {
    let answer = () => {};
    const asked = vi.mocked(stat).mockClear().mockImplementation(() => new Promise((_, reject) => { answer = () => reject(new Error("no such drive")); }));
    try {
      expect(await watched(0.005, undefined, ["-i", join(dir, "take.mp4")])).toBeUndefined();
      expect(asked).toHaveBeenCalledTimes(1);
    } finally {
      asked.mockReset();
      answer();
    }
  });

  it("can be asked how much of a processor it had, on every system", async () => {
    const before = await processorSeconds(process.pid);
    expect(before).toBeGreaterThan(0);
    const start = process.cpuUsage(), deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const used = process.cpuUsage(start);
      if (used.user + used.system >= 350_000) break;
    }
    expect(await processorSeconds(process.pid)).toBeGreaterThan(before! + 0.2);
    expect(await processorSeconds(2 ** 30)).toBeUndefined();
  });
});

describe("a video whose graphics chip lets it down", () => {
  let project: Project, timeline: Timeline, source: string;
  beforeAll(async () => {
    source = join(dir, "take.mp4");
    await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=5", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=5",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
    project = createProject("Stuck chip", { width: 320, height: 180, fps: 30 });
    project.media.push({ id: "take", name: "take", kind: "video", path: source, ...probeToAssetFields(await probeMedia(source)),
      originalPlaybackType: 'video/mp4; codecs="avc1.64000d, mp4a.40.2"' });
    timeline = timelineFromKeepRanges(project.id, "take", [{ start: 0.5, end: 2.5 }, { start: 3, end: 5 }]);
  });

  /**
   * Scarlet beside a chip that fails the runs `fails` picks, the way `how` says. x264 makes the hardware encoder's pictures, so
   * these run on a computer without one. Returns what each run used the chip for.
   */
  async function beside<T>(fails: (args: string[]) => boolean, work: () => Promise<T>, how = STUCK, encoder = "h264_videotoolbox") {
    const ffmpegPath = await tool(how);
    const capture = exec.runCapture, run = exec.runFfmpeg;
    /** The same run with x264 in place of the encoder and its settings, in every output: a preview makes several sections in one run. */
    const onX264 = (args: string[]) => {
      const soft: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== encoder) { soft.push(args[i]!); continue; }
        soft.push("libx264", "-qp", "20", "-threads", "2");
        i = args.indexOf("-pix_fmt", i) - 1;
      }
      return soft;
    };
    const chip: string[] = [];
    const spies = [
      vi.spyOn(exec, "ffmpegEncoders").mockResolvedValue(new Set([encoder])),
      vi.spyOn(exec, "runCapture").mockImplementation((bin, args, opts) => args.includes(encoder)
        ? Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" }) : capture(bin, args, opts)),
      vi.spyOn(exec, "runFfmpeg").mockImplementation((args, opts) => {
        if (!args.includes(encoder)) return run(args, opts);
        const failed = fails(args), { ffmpeg } = exec.spawnStats;
        const running = failed ? run(args, { ...opts, ffmpegPath }) : run(onX264(args), opts);
        // While the chip is left alone, a run for it never starts.
        if (exec.spawnStats.ffmpeg > ffmpeg) chip.push(`${args.includes("-hwaccel") ? "decode and " : ""}encode${failed ? " failed" : ""}`);
        return running;
      }),
    ];
    try { return { result: await work(), chip }; }
    finally { for (const spy of spies) spy.mockRestore(); }
  }

  let videos = 0;
  /** Every picture and sound of an export or a preview made from an empty cache. */
  async function video(quality: "delivery" | "preview", opts: { hwaccel: "videotoolbox" | "nvenc" | "none"; softwareDecode?: boolean }) {
    const name = join(dir, `video-${videos++}`);
    const { encoder, warnings } = await renderFullCached(project, timeline, name, `${name}.mp4`,
      { mediaRoot: dir, quality, segmentSeconds: 2, concurrency: 1, ...opts });
    return { frames: await decoded(`${name}.mp4`), encoder, warnings };
  }
  const decoded = async (file: string) => (await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0", "-f", "framemd5", "-"])).stdout.toString();

  it.skipIf(process.platform === "win32").each(["delivery", "preview"] as const)("is read on the CPU instead, and comes out as if it always had been (%s)", async quality => {
    const begun = await beside(() => false, () => video(quality, { hwaccel: "videotoolbox", softwareDecode: true }));
    const { result, chip } = await beside(args => args.includes("-hwaccel"), () => video(quality, { hwaccel: "videotoolbox" }));
    // The chip is waited for once.
    expect(chip).toEqual(["decode and encode failed", ...begun.chip]);
    expect(result.encoder).toBe("h264_videotoolbox");
    expect(result.warnings).toContainEqual(expect.stringContaining("(the graphics chip stopped answering); used software decoding."));
    expect(result.frames).toBe(begun.result.frames);
  });

  it.skipIf(process.platform === "win32").each([["delivery", STUCK], ["preview", STUCK], ["delivery", CRASHED], ["preview", CRASHED]] as const)(
    "goes on with x264 when the encoder fails too, and comes out as if it had begun with it (%s: %s)", async (quality, how) => {
      const begun = await video(quality, { hwaccel: "none" });
      const { result, chip } = await beside(() => true, () => video(quality, { hwaccel: "videotoolbox" }), how);
      expect(chip.at(-1)).toBe("encode failed");
      expect(result.encoder).toBe("libx264");
      expect(result.frames).toBe(begun.frames);
    });

  it.skipIf(process.platform === "win32").each([["videotoolbox", CRASHED], ["nvenc", CRASHED], ["nvenc", STUCK]] as const)(
    "keeps its encoder when only the decoder lets it down (%s: %s)", async (hwaccel, how) => {
      const { result } = await beside(args => args.includes("-hwaccel"), () => video("delivery", { hwaccel }), how, `h264_${hwaccel}`);
      expect(result.encoder).toBe(`h264_${hwaccel}`);
    });

  it.skipIf(process.platform === "win32")("still gets its preview copy", async () => {
    const copy = async (name: string, fails: (args: string[]) => boolean) => {
      const { result, chip } = await beside(fails, () => makeProxy(source, join(dir, name), { height: 90, hwaccel: "videotoolbox" }));
      return { encoder: result.encoder, warnings: result.warnings, chip, frames: await decoded(join(dir, name)) };
    };
    // As it comes out when the decoder is left alone from the start: a virtual Mac's chip doesn't decode to the very values a processor does.
    chipWatch.restUntil = Infinity;
    const { encoder, chip, frames } = await copy("plain.mp4", () => false);
    expect(chip).toEqual(["encode"]);
    rested();
    const why = [expect.stringContaining("(the graphics chip stopped answering)")];
    const decoder = (args: string[]) => args.includes("-hwaccel");
    expect(await copy("decoder.mp4", decoder)).toEqual({ encoder, warnings: why, chip: ["decode and encode failed", "encode"], frames });
    // The next one doesn't wait for the decoder as well.
    expect(await copy("next.mp4", decoder)).toEqual({ encoder, warnings: [], chip: ["encode"], frames });
    rested();
    expect(await copy("encoder.mp4", () => true)).toMatchObject({ encoder: "libx264", warnings: why, chip: ["decode and encode failed", "encode failed"] });
  });

  it.skipIf(process.platform === "win32")("waits for a stuck encoder once while it plays, and still finds what that encoder made before", async () => {
    let stuck = false;
    const play = (start: number) => renderPlaybackSegment(project, timeline, { start, end: start + 1 }, join(dir, "played"), join(dir, `played-${start}.mp4`),
      { mediaRoot: dir, hwaccel: "videotoolbox", softwareDecode: true });
    const { chip } = await beside(() => stuck, async () => {
      expect(await play(0)).toEqual({ warnings: [] });
      stuck = true;
      for (const start of [1, 2]) expect(await play(start)).toEqual({ warnings: [expect.stringContaining("(the graphics chip stopped answering); retried with libx264.")] });
      expect(await makeProxy(source, join(dir, "during.mp4"), { height: 90, hwaccel: "videotoolbox" })).toMatchObject({ encoder: "libx264" });
      expect(await play(0)).toEqual({ warnings: [] });
      stuck = false;
      rested();
      expect(await play(3)).toEqual({ warnings: [] });
    });
    expect(chip).toEqual(["encode", "encode failed", "encode"]);
  });
});
