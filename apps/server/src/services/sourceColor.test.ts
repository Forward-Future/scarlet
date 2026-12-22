import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { colorFrameJpeg, decodeColorFrame } from "@scarlet/mcp/color-analysis";
import { packSheet, resolveFfmpeg, resolveMediaFileAsync, runCapture } from "@scarlet/render";
import { createProject, sha256, type MediaAsset } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { snapshot } from "../devices/projectSnapshot.js";
import * as machine from "./machine.js";
import { ingestMedia, relinkMedia } from "./ingest.js";
import { pictureLane } from "./pictureWork.js";
import { packSourcePictures, prepareSourceColor, readSourceColor, sourceColorPath, type SourceColor } from "./sourceColor.js";
import { claimProjectCache, clearClaimedCache, projectBusy, storageProjects } from "./storage.js";

let ctx: Ctx, root: string, id: string;
const original: MediaAsset = { id: "studio", name: "Camera", path: "camera.mp4", kind: "video", duration: 1,
  width: 96, height: 54, fps: 24, color: { read: 2 } };
beforeEach(async () => {
  // These fixtures expect background decoding to be admitted, regardless of host memory pressure.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: false });
  root = await mkdtemp(join(tmpdir(), "scarlet-import-color-"));
  ({ ctx } = createApp({ dataDir: root, env: {}, skillsSeedDir: join(root, "empty"), log() {} }));
  id = ctx.repos.projects.insert(createProject("Import")).id;
  ctx.paths.ensureProject(id);
});
afterEach(async () => {
  await ctx.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/** A second of black, gray and white, brought in as the editor brings in a recording. */
async function imported() {
  const video = join(root, "fixture.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    "nullsrc=s=96x54:r=24:d=1,geq=lum='if(lt(N,8),16,if(lt(N,16),126,235))':cb=128:cr=128",
    "-c:v", "libx264", "-threads", "1", "-crf", "0", video]);
  if (ctx.render.hardwareProxies) vi.spyOn(ctx.render, "hardwareProxies").mockResolvedValue(false);
  return ingestMedia(ctx, { id }, { type: "path", path: video }, {
    transcription: { provider: undefined, revision: 0, signal: new AbortController().signal },
  });
}

it("prepares real converted source pictures in the background at import and includes them in Clear cache", async () => {
  const asset = await imported();
  const path = sourceColorPath(ctx, id, asset.id);
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 8000 });
  const media = ctx.repos.projects.getMedia(asset.id)!;
  expect(media.status).toBe("ready");
  const value = await readSourceColor(ctx, id, media);
  expect(value?.frames.map(f => f.time)).toEqual([1 / 6, .5, 5 / 6]);
  expect(value?.frames[0]?.nearBlackPct).toBe(100);
  expect(value?.frames[1]?.mean).toBeCloseTo(.5, 1);
  expect(value?.frames[2]?.nearWhitePct).toBe(100);
  expect(decodeColorFrame(Buffer.from(value!.frames[0]!.jpeg, "base64"))).toMatchObject({ width: 96, height: 54 });
  expect((await storageProjects(ctx))[0]?.proxies).toContain(basename(path));
  const files = ctx.db.transaction(() => claimProjectCache(ctx, id, ["proxies"]), "immediate")();
  await clearClaimedCache(ctx, id, files);
  expect(await readSourceColor(ctx, id, media)).toBeUndefined();
});

async function recording(media: MediaAsset = original) {
  await writeFile(join(ctx.paths.media(id), media.path), "recording");
  return ctx.repos.projects.putMedia(id, media, "ready");
}

// A single opaque red PNG. The JPEG representation is less exact than the measured pixels.
async function red() {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=32x18,format=rgb24",
    "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
  return stdout;
}

it("shares work, caps long recordings, reads without decoding again, and invalidates the original and conversion", async () => {
  const media = await recording({ ...original, duration: 4 * 3600, color: { log: "LogC" } });
  const decode = vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(await red());
  const prepare = () => prepareSourceColor(ctx, id, media);
  const [a, b] = await Promise.all([prepare(), prepare()]);
  expect(a?.frames).toHaveLength(12);
  expect(a?.frames[0]?.meanRGB).toEqual([1, 0, 0]);
  expect(a?.frames.at(-1)?.time).toBe(13_800);
  expect(decode.mock.calls[0]?.[2]).toMatchObject({ format: "png", log: { curve: "logc3" } });
  expect(a).toEqual(b);
  expect(await readSourceColor(ctx, id, media)).toEqual(a);
  expect(await prepare()).toEqual(a);
  expect(decode).toHaveBeenCalledTimes(12);
  expect(await readSourceColor(ctx, id, { ...media, color: { hdr: "hlg" } })).toBeUndefined();
  await writeFile(join(ctx.paths.media(id), media.path), "replacement");
  expect(await readSourceColor(ctx, id, media)).toBeUndefined();
});

it("measures a recording again that was read while HD footage naming no colour came out in the wrong one", async () => {
  const media = await recording();
  const decode = vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(await red());
  await prepareSourceColor(ctx, id, media);
  const path = sourceColorPath(ctx, id, media.id), file = (await resolveMediaFileAsync(ctx.paths.media(id), media))!, info = await stat(file);
  const earlier = sha256(JSON.stringify([1, file, info.size, info.mtimeMs, info.ctimeMs, media.duration, media.fps, media.width, media.height,
    undefined, undefined, undefined, undefined, undefined]));
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), key: earlier }));
  expect(await readSourceColor(ctx, id, media)).toBeUndefined();
  expect((await prepareSourceColor(ctx, id, media))?.frames).toHaveLength(3);
  expect(decode).toHaveBeenCalledTimes(6);
});

it("invalidates earlier iPhone HLG readings without disturbing other clips", async () => {
  const iphone = await recording({ ...original, color: { hdr: "hlg", sdrLook: "iphone" } });
  const samsung = await recording({ ...original, id: "sam", path: "sam.mp4", color: { hdr: "hlg", sdrLook: "samsung" } });
  vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(await red());
  await prepareSourceColor(ctx, id, iphone);
  await prepareSourceColor(ctx, id, samsung);
  const path = sourceColorPath(ctx, id, iphone.id), file = (await resolveMediaFileAsync(ctx.paths.media(id), iphone))!, info = await stat(file);
  const legacy = sha256(JSON.stringify([2, file, info.size, info.mtimeMs, info.ctimeMs, iphone.duration, iphone.fps,
    iphone.width, iphone.height, "hlg", 6, "iphone", undefined, undefined]));
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), key: legacy }));
  expect(await readSourceColor(ctx, id, iphone)).toBeUndefined();
  expect(await readSourceColor(ctx, id, samsung)).toBeDefined();
});

it("ignores unsupported, offline and paused media, damaged caches and decoder failures", async () => {
  const media = await recording();
  const decode = vi.spyOn(ctx.render, "extractFrame").mockRejectedValue(new Error("unreadable"));
  for (const item of [{ ...media, kind: "graphic" as const }, { ...media, hasAlpha: true }, { ...media, missing: true }]) {
    expect(await prepareSourceColor(ctx, id, item)).toBeUndefined();
  }
  ctx.repos.projects.update(id, { mediaPaused: true });
  expect(await prepareSourceColor(ctx, id, media)).toBeUndefined();
  expect(decode).not.toHaveBeenCalled();
  ctx.repos.projects.update(id, { mediaPaused: false });
  await writeFile(sourceColorPath(ctx, id, media.id), "{");
  expect(await readSourceColor(ctx, id, media)).toBeUndefined();
  expect(await prepareSourceColor(ctx, id, media)).toBeUndefined();
  expect(decode).toHaveBeenCalledOnce();
  expect(ctx.repos.projects.getMedia(media.id)?.status).toBe("ready");
  decode.mockResolvedValue(await red());
  expect((await prepareSourceColor(ctx, id, media))?.frames).toHaveLength(3);
});

it("lets project work finish successfully when a background sample cannot be decoded", async () => {
  const media = await recording();
  let pending: Promise<unknown>[] = [];
  vi.spyOn(ctx.render, "extractFrame").mockImplementationOnce(async () => {
    pending = [...ctx.pending];
    throw new Error("unreadable picture");
  });
  expect(await prepareSourceColor(ctx, id, media)).toBeUndefined();
  expect(pending.length).toBeGreaterThan(0);
  await expect(Promise.all(pending)).resolves.toBeDefined();
  expect(await readSourceColor(ctx, id, media)).toBeUndefined();
});

it("never publishes pictures from a source replaced mid-read", async () => {
  const media = await recording(), bytes = await red();
  vi.spyOn(ctx.render, "extractFrame").mockImplementationOnce(async () => {
    await writeFile(join(ctx.paths.media(id), media.path), "replacement");
    return bytes;
  }).mockResolvedValue(bytes);
  expect(await prepareSourceColor(ctx, id, media)).toBeUndefined();
  expect(existsSync(sourceColorPath(ctx, id, media.id))).toBe(false);
});

it("holds background color sampling under memory pressure and resumes when memory recovers", async () => {
  const media = await recording();
  const decode = vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(await red());
  const lane = pictureLane(ctx);
  const capacity = { concurrency: 1, burst: 0, lowMemory: false };
  const limits = vi.mocked(machine.effectiveRenderLimits);
  limits.mockReturnValue({ ...capacity, lowMemory: true });
  const samples = prepareSourceColor(ctx, id, media);
  try {
    await vi.waitFor(() => expect(lane.queued).toBe(1), { timeout: 10_000 });
    expect(decode).not.toHaveBeenCalled();
  } finally {
    limits.mockReturnValue(capacity);
    lane.memoryChanged(capacity);
  }
  expect((await samples)?.frames).toHaveLength(3);
  expect(lane.queued).toBe(0);
});

it.each(["a new recording", "a recording located again"])("keeps no backup, move or cleanup waiting for the colors of %s while memory is low", async recording => {
  const lane = pictureLane(ctx);
  const capacity = { concurrency: 1, burst: 0, lowMemory: false };
  const limits = vi.mocked(machine.effectiveRenderLimits);
  let bring: () => Promise<{ id: string }> = imported;
  if (recording === "a recording located again") {
    ctx.repos.settings.update({ mediaStorage: "link" });
    const { id: mediaId } = await imported();
    await vi.waitFor(() => {
      expect(ctx.repos.projects.getMedia(mediaId)?.status).toBe("ready");
      expect(existsSync(sourceColorPath(ctx, id, mediaId))).toBe(true);
    }, { timeout: 8000 });
    const moved = join(root, "moved.mp4");
    await rename(join(root, "fixture.mp4"), moved);
    bring = () => relinkMedia(ctx, id, mediaId, moved, localUser(ctx));
  }
  limits.mockReturnValue({ ...capacity, lowMemory: true });
  const asset = await bring();
  try {
    await vi.waitFor(() => {
      expect(ctx.repos.projects.getMedia(asset.id)?.status).toBe("ready");
      expect(lane.queued).toBe(1);
    }, { timeout: 10_000 });
    const { manifest } = await vi.waitFor(() => snapshot(ctx, id, "backup"), { timeout: 5000 });
    expect(manifest.rows.media).toHaveLength(1);
    expect(projectBusy(ctx, id)).toBe(false);
    // The colors are still to be read, which whoever empties the Trash gives a moment to stop (`removeTrashed`).
    expect([lane.queued, ctx.projectWorkPending(id)]).toEqual([1, true]);
  } finally {
    limits.mockReturnValue(capacity);
    lane.memoryChanged(capacity);
  }
  await vi.waitFor(async () => expect(await readSourceColor(ctx, id, ctx.repos.projects.getMedia(asset.id)!)).toBeDefined(), { timeout: 8000 });
});

it("stops with the project and permits a clean retry", async () => {
  const media = await recording(), bytes = await red();
  const decode = vi.spyOn(ctx.render, "extractFrame").mockImplementationOnce(async () => {
    ctx.stopMedia(id, false);
    return bytes;
  }).mockResolvedValue(bytes);
  expect(await prepareSourceColor(ctx, id, media)).toBeUndefined();
  expect(decode).toHaveBeenCalledOnce();
  expect(existsSync(sourceColorPath(ctx, id, media.id))).toBe(false);
  expect((await prepareSourceColor(ctx, id, media))?.frames).toHaveLength(3);
  expect(decode).toHaveBeenCalledTimes(4);
});

it("keeps every mixed-size picture centered in time order and leaves uniform sheets unchanged", async () => {
  const tile = (width: number, height: number, gray: number, time: number): SourceColor["frames"][number] => {
    const level = gray / 255;
    return { width, height, time, jpeg: colorFrameJpeg({ width, height, rgb: Buffer.alloc(width * height * 3, gray) }),
      mean: level, p01: level, p10: level, p50: level, p90: level, p99: level, meanRGB: [level, level, level],
      saturation: 0, nearBlackPct: 0, nearWhitePct: 0, whitePct: 0, shadowContrast: null };
  };
  const a = tile(480, 270, 30, 4), b = tile(270, 480, 94, 8), c = tile(480, 270, 220, 12);
  const { jpeg, columns, timestamps } = await packSourcePictures([a, b, c]);
  expect(columns).toBe(3);
  expect(timestamps).toEqual([4, 8, 12]);
  const { width, height, rgb } = decodeColorFrame(Buffer.from(jpeg, "base64"));
  const pixel = (x: number) => rgb[3 * (width * Math.floor(height / 2) + Math.floor(width * x))]!;
  for (const [i, value] of [30, 94, 220].entries()) expect(Math.abs(pixel((i + .5) / 3) - value)).toBeLessThan(4);
  // The portrait cell has side bars. A stretched or off-center picture would light one of these.
  expect(pixel(.38)).toBeLessThan(4);
  expect(pixel(.62)).toBeLessThan(4);
  expect(await packSourcePictures([a, c])).toEqual(await packSheet([a, c].map(f => Buffer.from(f.jpeg, "base64")), [4, 12], false));
});
