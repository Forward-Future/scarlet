import fs, { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { encodeWaveformCache, WAVEFORM_CACHE_VERSION } from "@scarlet/render";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { audioLane } from "./audioWork.js";
import * as diskSpace from "./diskSpace.js";
import { ingestMedia, relinkMedia } from "./ingest.js";
import { transcribeMedia } from "./transcription.js";
import { getWaveform, readWaveformCache } from "./waveforms.js";

it("keeps a GiB free for a local copy, leaves the original alone and accepts a retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-local-copy-"));
  const env = { SCARLET_MIN_FREE_BYTES: "9999999999999999" };
  const { ctx } = createApp({ dataDir: dir, env, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Import"));
    const source = join(dir, "recording.png");
    await writeFile(source, "fixture");
    const check = vi.spyOn(diskSpace, "assertDiskSpace");
    const probe = vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false });
    const add = () => ingestMedia(ctx, project, { type: "path", path: source, hash: "known" }, {
      transcription: { provider: undefined, revision: 0, signal: new AbortController().signal },
      tryClone: async () => false,
    });
    ctx.repos.settings.update({ mediaStorage: "copy" });
    await expect(add()).rejects.toMatchObject({ status: 507, code: "insufficient_space" });
    expect(check).toHaveBeenCalledWith(ctx.paths.media(project.id), 1024 ** 3 + 7, expect.any(String), env);
    expect(probe).not.toHaveBeenCalled();
    expect(await fs.readdir(ctx.paths.media(project.id))).toEqual([]);
    expect(ctx.repos.projects.listMedia(project.id)).toEqual([]);
    expect(await fs.readFile(source, "utf8")).toBe("fixture");
    ctx.repos.settings.update({ mediaStorage: "auto" });
    expect((await add()).storage).toBe("linked");
    expect(check).toHaveBeenCalledOnce();
    env.SCARLET_MIN_FREE_BYTES = "0";
    ctx.repos.settings.update({ mediaStorage: "copy" });
    const copied = await add();
    expect(await fs.readFile(join(ctx.paths.media(project.id), copied.path), "utf8")).toBe("fixture");
  } finally { await ctx.close(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); }
});

it.each(["copy", "auto"] as const)("gives a recording its name once all of it is in the project, so what a crash or a stopped import leaves never passes for footage (%s)", async mediaStorage => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-local-copy-"));
  const { ctx } = createApp({ dataDir: join(dir, "library"), env: {}, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Import")), media = ctx.paths.media(project.id);
    const source = join(dir, "recording.png");
    await writeFile(source, "fixture");
    vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false });
    ctx.repos.settings.update({ mediaStorage });
    const add = (tryClone: NonNullable<Parameters<typeof ingestMedia>[3]["tryClone"]>, signal?: AbortSignal) =>
      ingestMedia(ctx, project, { type: "path", path: source, hash: "known", signal }, {
        transcription: { provider: undefined, revision: 0, signal: new AbortController().signal }, tryClone,
      });
    let during: string[] = [];
    const copied = await add(async (from, to) => {
      await fs.copyFile(from, to);
      during = await fs.readdir(media);
      return true;
    });
    expect(during).toEqual([`.${copied.path}.part`]);
    expect(await fs.readdir(media)).toEqual([copied.path]);
    // On a drive that can't clone, macOS makes an ordinary copy instead, which Cancel or a quit stops part-way.
    const stop = new AbortController();
    await expect(add(async (_from, to) => {
      await writeFile(to, "fix");
      stop.abort();
      throw stop.signal.reason;
    }, stop.signal)).rejects.toThrow();
    expect(await fs.readdir(media)).toEqual([copied.path]);
  } finally { await ctx.close(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); }
});

it.each(["path", "upload"] as const)("keeps a finished file from a %s that a scanner on Windows holds for a moment", async type => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-local-copy-"));
  const { ctx } = createApp({ dataDir: join(dir, "library"), env: {}, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Import"));
    const source = join(dir, "recording.png");
    await writeFile(source, "fixture");
    vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false });
    ctx.repos.settings.update({ mediaStorage: "copy" });
    const publish = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
    syncBuiltinESMExports();
    const copied = await ingestMedia(ctx, project, { type, path: source, hash: "known" }, {
      transcription: { provider: undefined, revision: 0, signal: new AbortController().signal },
    });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(join(ctx.paths.media(project.id), copied.path), "utf8")).toBe("fixture");
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("stores a 360° source's projection and keeps it when an incompatible replacement is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-ingest-sphere-"));
  const { ctx } = createApp({
    dataDir: dir, env: {}, log() {},
    render: {
      ...scarletRenderAdapter,
      async probeMedia(path) {
        return { duration: 2, fps: 30, width: 640, height: 320, hasAudio: false, kind: "video",
          ...(path.endsWith("sphere.mp4") ? { projection: "equirectangular" } : {}) };
      },
    },
  });
  try {
    ctx.repos.settings.update({ mediaStorage: "link" });
    const project = ctx.repos.projects.insert(createProject("Panorama"));
    const source = join(dir, "sphere.mp4");
    const flat = join(dir, "flat.mp4");
    await Promise.all([writeFile(source, "tagged"), writeFile(flat, "untagged")]);
    const added = await ingestMedia(ctx, project, { type: "path", path: source },
      { transcription: { provider: undefined, revision: 0, signal: ctx.shutdown } });
    expect(added.projection).toBe("equirectangular");
    expect(ctx.repos.projects.getMedia(added.id)?.projection).toBe("equirectangular");

    await expect(relinkMedia(ctx, project.id, added.id, flat, { id: "editor", name: "Editor" }))
      .rejects.toThrow(/different picture projection/);
    expect(ctx.repos.projects.getMedia(added.id)).toMatchObject({ path: await fs.realpath(source), projection: "equirectangular" });
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("keeps both microphone waveforms warm and reads replacements and legacy JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-mic-waveforms-"));
  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    ctx.repos.projects.insert({ ...createProject("Waveforms"), id: "p" });
    ctx.paths.ensureProject("p");
    const recording = join(ctx.paths.waveforms("p"), `recording.v${WAVEFORM_CACHE_VERSION}.waveform`);
    const samples = (n: number) => encodeWaveformCache({ duration: 1, pointsPerSecond: 1,
      peaks: Float32Array.of(n), rms: Float32Array.of(n) });
    await writeFile(recording, samples(0.5));
    await writeFile(join(ctx.paths.waveforms("p"), "mic.json"), JSON.stringify({ duration: 1, pointsPerSecond: 1, peaks: [0.75] }));
    const first = await readWaveformCache(ctx, "p", "recording");
    expect((await readWaveformCache(ctx, "p", "mic"))?.peaks).toEqual([0.75]);
    const linked = join(dir, "linked.mkv");
    const lookups = vi.spyOn(fs, "realpath");
    try {
      expect(await readWaveformCache(ctx, "p", "recording", { storage: "linked", path: linked })).toBe(first);
      expect(lookups).not.toHaveBeenCalledWith(linked);
    } finally { lookups.mockRestore(); }
    await writeFile(recording + ".part", samples(1));
    await rename(recording + ".part", recording);
    expect((await readWaveformCache(ctx, "p", "recording"))?.peaks[0]).toBe(1);
    // A request can rebuild a legacy waveform on the recording clock once the original is present.
    await writeFile(join(ctx.paths.media("p"), "mic.mkv"), "fixture");
    const decode = vi.spyOn(ctx.render, "extractWaveformFull").mockResolvedValueOnce({
      duration: 1, pointsPerSecond: 1, peaks: Float32Array.of(0.5), rms: Float32Array.of(0.25),
    });
    try {
      const updated = await getWaveform(ctx, { id: "mic", projectId: "p", name: "mic", path: "mic.mkv", kind: "video", status: "ready" });
      expect(updated?.peaks[0]).toBe(0.5);
      expect((await readWaveformCache(ctx, "p", "mic"))?.peaks[0]).toBe(0.5);
      expect(decode).toHaveBeenCalledOnce();
    } finally { decode.mockRestore(); }
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("starts the next audio job immediately when local Whisper has no words to align", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-silent-transcript-"));
  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    ctx.speakers.beside = false;
    vi.spyOn(ctx.speakers, "ensure").mockResolvedValue();
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: "fixture-whisper" } });
    const project = ctx.repos.projects.insert(createProject("Silence"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id, { id: "silence", name: "Silence", path: "silent.wav", kind: "audio" }, "ready");
    await writeFile(join(ctx.paths.media(project.id), media.path), "fixture");
    const nextJob = vi.fn(async () => {});
    vi.spyOn(WhisperCppProvider.prototype, "transcribe").mockImplementation(async () => {
      void audioLane(ctx).run({ mediaId: "next", kind: "page" }, undefined, nextJob);
      return { segments: [] };
    });
    await transcribeMedia(ctx, project.id, media);
    expect(nextJob).toHaveBeenCalledOnce();
  } finally { await ctx.close(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); }
});
