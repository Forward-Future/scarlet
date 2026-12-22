import { randomUUID } from "node:crypto";
import { lstat, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { analyzeColor, colorFrameJpeg, decodeColorFrame, shadowDetail } from "@scarlet/mcp/color-analysis";
import { indexedFrameInput, LOG_CONVERSION_REVISION, logConversionOf, packSheet, resolveMediaFileAsync, toneMapRevision } from "@scarlet/render";
import { sha256, type MediaAsset } from "@scarlet/timeline";
import { z } from "zod";
import type { Ctx } from "../context.js";
import { logId } from "../logText.js";
import { atomicWriteFile, sameStamp } from "../util.js";
import { AnalysisCache } from "./analysisCache.js";
import { editorFirst } from "./editorFirst.js";
import { pictureDecoder, pictureLane } from "./pictureWork.js";

const MAX_FRAMES = 12, MAX_BYTES = 4 * 1024 * 1024;
const unit = z.number().min(0).max(1), percent = z.number().min(0).max(100);
const frame = z.object({
  time: z.number().nonnegative(), width: z.int().positive().max(768), height: z.int().positive().max(768),
  jpeg: z.string().startsWith("/9j/").base64(),
  mean: unit, p01: unit, p10: unit, p50: unit, p90: unit, p99: unit, meanRGB: z.tuple([unit, unit, unit]),
  saturation: unit, nearBlackPct: percent, nearWhitePct: percent, whitePct: percent,
  shadowContrast: unit.nullable(),
});
const record = z.object({ key: z.string(), frames: z.array(frame).min(1).max(MAX_FRAMES) });
export type SourceColor = Pick<z.infer<typeof record>, "frames">;

/** Every time here is on the requested timeline, in the same order as the visible cells. */
export async function packSourcePictures(frames: SourceColor["frames"]) {
  const first = frames[0];
  if (!first || frames.length > MAX_FRAMES) throw new Error("Choose one to twelve pictures.");
  const mixed = frames.some(f => f.width !== first.width || f.height !== first.height);
  return packSheet(frames.map(f => Buffer.from(f.jpeg, "base64")), frames.map(f => f.time), mixed ? "mixed-jpeg" : false);
}

// One replaceable file per recording. The same disk budget, eviction and Clear cache as the playback copies.
export function sourceColorPath(ctx: Ctx, projectId: string, mediaId: string) {
  return join(ctx.paths.proxies(projectId), `color-${sha256(mediaId)}.json`);
}

async function source(ctx: Ctx, projectId: string, media: MediaAsset) {
  if (media.kind !== "video" || media.hasAlpha || media.missing || !media.duration || !media.width || !media.height) return;
  const file = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
  if (!file) return;
  const info = await stat(file);
  if (!info.size || (media.fingerprintStamp && !sameStamp(info, media.fingerprintStamp))) return;
  const { hdr, sdrLook } = media.color ?? {}, log = logConversionOf(media.color);
  // Preparation can overlap the first fingerprint. Bind to the exact original, even if it has no hash yet.
  // Readings before 2 had HD footage that names no colour in the wrong one, and counted only 255 as white.
  const key = sha256(JSON.stringify([2, file, info.size, info.mtimeMs, info.ctimeMs, media.duration, media.fps,
    media.width, media.height, hdr, hdr && toneMapRevision(hdr), sdrLook, ...(sdrLook === "iphone" ? ["srgb"] : []), log, log && LOG_CONVERSION_REVISION]));
  return { file, key, hdr, sdrLook, log, width: Math.max(2, Math.floor(media.width * Math.min(1, 480 / Math.max(media.width, media.height)))),
    duration: media.duration };
}

async function cached(path: string, key: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_BYTES) return;
    const value = record.safeParse(JSON.parse(await readFile(path, "utf8")));
    if (value.success && value.data.key === key) return { frames: value.data.frames };
  } catch { /* An old, partial or absent cache is a miss. */ }
}

/** Prompt assembly only reads completed pictures. It never waits for a decode. */
export async function readSourceColor(ctx: Ctx, projectId: string, media: MediaAsset): Promise<SourceColor | undefined> {
  const current = await source(ctx, projectId, media).catch(() => undefined);
  if (current) return cached(sourceColorPath(ctx, projectId, media.id), current.key);
}

// Share in-flight jobs, retaining only the disk copy afterwards. One decode at a time behind the editor's requests.
const queues = new WeakMap<Ctx, AnalysisCache<SourceColor | undefined>>();
export async function prepareSourceColor(ctx: Ctx, projectId: string, media: MediaAsset): Promise<SourceColor | undefined> {
  const unavailable = () => {
    if (!ctx.shutdown.aborted && !ctx.mediaSignal(projectId).aborted) ctx.log(`[media] color preview unavailable for ${logId(media.id)}`);
    return undefined;
  };
  try {
    const signal = ctx.mediaSignal(projectId);
    signal.throwIfAborted();
    const input = await source(ctx, projectId, media);
    if (!input) return;
    const { file, key, duration, width, hdr, sdrLook, log } = input;
    const path = sourceColorPath(ctx, projectId, media.id);
    let queue = queues.get(ctx);
    if (!queue) queues.set(ctx, queue = new AnalysisCache(() => 0, 0, 1));
    // Project waiters also observe the tracked worker. Settle optional decode failures before tracking it.
    return await queue.get(path + key, stop => ctx.track(editorFirst.run(() => true, async () => {
      const hit = await cached(path, key);
      if (hit) return hit;
      const lane = pictureLane(ctx);
      const decoder = await pictureDecoder(ctx.settings().render.hwaccel);
      const indexedMp4 = await indexedFrameInput(file, media, stop);
      const count = Math.min(MAX_FRAMES, Math.max(3, Math.ceil(duration / 30)), Math.max(1, Math.floor(duration * (media.fps ?? 24))));
      const frames: SourceColor["frames"] = [];
      for (let i = 0; i < count; i++) {
        stop.throwIfAborted();
        const time = (i + .5) * duration / count;
        const bytes = await lane.run(active => ctx.render.extractFrame(file, time, {
          width, format: "png", signal: active, decoder, indexedMp4, fps: media.fps, hdr, sdrLook, log,
        }), { signal: stop, priority: "background" });
        stop.throwIfAborted();
        const picture = decodeColorFrame(bytes);
        const { luma, meanRGB, saturation, clipPct } = analyzeColor(picture);
        const shadows = shadowDetail(picture);
        frames.push({ time, width: picture.width, height: picture.height, jpeg: colorFrameJpeg(picture),
          ...luma, meanRGB, saturation, nearBlackPct: shadows.nearBlackPct, nearWhitePct: shadows.nearWhitePct,
          whitePct: clipPct.white, shadowContrast: shadows.contrast });
      }
      stop.throwIfAborted();
      const current = ctx.repos.projects.getMedia(media.id);
      if (!current || current.projectId !== projectId || current.status === "failed" || (await source(ctx, projectId, current))?.key !== key) return;
      stop.throwIfAborted();
      const data = JSON.stringify({ key, frames });
      if (Buffer.byteLength(data) > MAX_BYTES) return;
      await atomicWriteFile(path, data, `${path}.${randomUUID()}.part`, { mode: 0o600 });
      // A removal can land between the ownership check and the rename.
      if (!ctx.repos.projects.getMedia(media.id)) { await rm(path, { force: true }); return; }
      return { frames };
    }).catch(unavailable), projectId, "unasked"), { signal });
  } catch {
    return unavailable();
  }
}
