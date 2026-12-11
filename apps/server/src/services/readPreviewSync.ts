import { stat } from "node:fs/promises";
import { resolveMediaFileAsync, screenFrames } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { notFound } from "../errors.js";
import { rememberLast, sameStamp } from "../util.js";
import { readingFrameSize, readingIdentity, type VideoMedia } from "./pictureReading.js";
import { machineBusy, pictureDecoder, pictureLane } from "./pictureWork.js";
import { agreePreviews, matchPreview, previewGray, type PreviewSync, type PreviewWindow } from "./previewSync.js";

const kept = new WeakMap<Ctx, Map<string, PreviewSync | null>>();

/** A silent recording sometimes shows the other camera in a preview while recording starts
 * and stops. Compare independent motion at the two ends. Neither end alone establishes sync. */
export async function readPreviewSync(ctx: Ctx, camera: VideoMedia, screen: VideoMedia, request: AbortSignal): Promise<PreviewSync | null> {
  request.throwIfAborted();
  if (!camera.duration || !screen.duration || camera.duration < 6 || screen.duration < 6) return null;
  const signal = AbortSignal.any([request, ctx.projectSignal(camera.projectId), AbortSignal.timeout(30_000)]);
  // A linked recording can be replaced in place while its original import hash stays the same.
  async function inspect(media: VideoMedia) {
    const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media, signal);
    if (!file) throw notFound("source file");
    const info = await stat(file);
    // The audio track and any measured silence belong to the file Scarlet imported.
    if (media.storage === "linked" && (!media.fingerprintStamp || !sameStamp(info, media.fingerprintStamp))) return null;
    const { dev, ino, size, mtimeMs, ctimeMs } = info;
    return { file, key: readingIdentity(1, media, file, dev, ino, size, mtimeMs, ctimeMs) };
  }
  const [cameraFile, screenFile] = await Promise.all([inspect(camera), inspect(screen)]);
  signal.throwIfAborted();
  if (!cameraFile || !screenFile) return null;
  const cache = kept.get(ctx) ?? new Map<string, PreviewSync | null>();
  kept.set(ctx, cache);
  const key = camera.hash && screen.hash && cameraFile.key + screenFile.key;
  const previous = key ? cache.get(key) : undefined;
  if (previous !== undefined) return previous;

  const gpu = await pictureDecoder(ctx.settings().render.hwaccel);
  const decoder = gpu === "cuda" || (gpu === "videotoolbox" && machineBusy()) ? gpu : undefined;
  async function source(media: VideoMedia, file: string, duration: number, seconds: number, maxSide: number) {
    const { width, height } = await readingFrameSize(media, file, maxSide);
    const span = Math.min(duration / 2, seconds);
    return async (last: boolean): Promise<PreviewWindow> => {
      const start = last ? duration - span : 0, fps = 15;
      const onFallback = (reason: string) => ctx.log(`[preview sync] ${media.id}: ${reason}`);
      return pictureLane(ctx).run(async signal => {
        const frames: Uint8Array[] = [];
        await screenFrames(file, { start, end: start + span },
          { width, height, fps, decoder, hdr: media.color?.hdr, sdrLook: media.color?.sdrLook, signal, onFallback },
          (_, rgb) => { frames.push(previewGray(rgb)); });
        return { width, height, start, fps, frames };
      }, { signal });
    };
  }
  const readCamera = await source(camera, cameraFile.file, camera.duration, 10, 160);
  const readScreen = await source(screen, screenFile.file, screen.duration, 3, 320);
  async function compare(last: boolean) {
    const a = await readCamera(last), b = await readScreen(last);
    signal.throwIfAborted();
    return matchPreview(a, b);
  }
  const first = await compare(false);
  const result = first && agreePreviews(first, await compare(true));
  signal.throwIfAborted();
  const [endCamera, endScreen] = await Promise.all([inspect(camera), inspect(screen)]);
  signal.throwIfAborted();
  if (endCamera?.key !== cameraFile.key || endScreen?.key !== screenFile.key) return null;
  return key ? rememberLast(cache, key, result, 32) : result;
}
