import { extractFrame, fileInDirectoryAsync, hasIndexedAvc, isStillAsset, renderTimelineFrame, timelinePreviewDecoder, type HdrTransfer, type LogConversion } from "@scarlet/render";
import type { MediaAsset, Project, Timeline, TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { clip, logId } from "../logText.js";
import { frameDecoder, machineBusy, pictureDecoder, pictureLane, type PicturePriority } from "./pictureWork.js";
import { previewPictures } from "./previewPictures.js";
import { wantSourceProxy } from "./sourcePreviews.js";
import { transitionPackFileMap } from "./transitions.js";

export interface TimelineFrameDecodeOptions {
  onFallback?: (key: string, message: string) => void;
}

/**
 * Decode one frame of a timeline version as JPEG, preferring a covering preview render
 * and otherwise compositing from preview proxies / GPU with CPU original fallback.
 */
export async function extractTimelineFrameJpeg(
  ctx: Ctx,
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  size: number,
  signal: AbortSignal,
  options: TimelineFrameDecodeOptions = {},
): Promise<Buffer> {
  const { fps, width, height } = project.settings;
  const time = range.start;
  const frame = Math.round(time * fps);
  const targetHeight = Math.min(height, ctx.settings().render.previewHeight, Math.ceil(size * height / Math.max(width, height)));
  const preview = ctx.renders.coveringPreview(project, timeline.version, range, targetHeight);
  const file = preview?.path && await fileInDirectoryAsync(ctx.paths.renders(project.id), preview.path);
  if (preview && file) {
    try {
      const local = time - (preview.range?.start ?? 0);
      // The middle of the frame: its start can round either side of `local` in the preview's clock.
      return await extractFrame(file, Math.max(0, local + 0.5 / fps), {
        width: Math.round(width * Math.min(1, size / Math.max(width, height))),
        signal,
        fps,
      });
    } catch (error) {
      signal.throwIfAborted();
      options.onFallback?.(
        `cached-frame/${preview.id}`,
        `[render] frame_fallback render=${logId(preview.id)} project=${logId(project.id)} version=${timeline.version} reason=cached_preview frame=${frame}: ${clip((error as Error)?.message ?? String(error))}`,
      );
    }
  }
  const root = ctx.paths.media(project.id);
  const lutRoots = ctx.paths.lutRoots;
  const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
  const chromePath = ctx.options.env?.SCARLET_CHROME || undefined;
  const pictures = previewPictures(root, { signal });
  let usedProxy = false;
  const accel = ctx.settings().render.hwaccel;
  // The editor waits on this picture: the CPU decodes it while the machine has room (`timelinePreviewDecoder`).
  const decoder = timelinePreviewDecoder(accel, await pictureDecoder(accel), !machineBusy());
  try {
    return await renderTimelineFrame(project, timeline, range, root, signal, size, {
      decoder,
      lutRoots,
      fontDirs,
      chromePath,
      transitionPacks: transitionPackFileMap(ctx),
      pictureSource: async (asset, ...args) => {
        const picture = await pictures(asset, ...args);
        if (picture) usedProxy = true;
        return picture;
      },
    });
  } catch (error) {
    if ((!usedProxy && !decoder) || signal.aborted) throw error;
    options.onFallback?.(
      `frame/${project.id}`,
      `[render] frame_fallback project=${logId(project.id)} version=${timeline.version} reason=decode_retry frame=${frame}`,
    );
    return renderTimelineFrame(project, timeline, range, root, signal, size, {
      lutRoots,
      fontDirs,
      chromePath,
      transitionPacks: transitionPackFileMap(ctx),
    });
  }
}

export interface SourceFrameDecodeOptions {
  preview?: boolean;
  area?: [number, number, number, number];
  grid?: { width: number; height: number };
  hdr?: HdrTransfer;
  log?: LogConversion;
  lut?: string;
  priority?: PicturePriority;
  onFallback?: (key: string, message: string) => void;
}

/**
 * Decode one frame of a source media asset as JPEG, using prepared preview pictures when
 * requested and falling back to the original media file via `ctx.render.extractFrame`.
 */
export async function extractSourceFrameJpeg(
  ctx: Ctx,
  media: MediaAsset & { projectId: string },
  file: string,
  t: number,
  width: number,
  signal: AbortSignal,
  options: SourceFrameDecodeOptions = {},
): Promise<Buffer> {
  const still = isStillAsset(media);
  const priority = options.priority ?? false;
  const cpuOnly = !!options.hdr || !!options.log || !!options.lut || still;
  if (options.preview && !options.area && !options.grid && media.fps && media.width && media.height) {
    const minimumHeight = Math.ceil(width * media.height / media.width);
    const picture = await previewPictures(ctx.paths.media(media.projectId), { signal })(media, t, t + 1 / media.fps, minimumHeight);
    if (picture) {
      try {
        return await ctx.render.extractFrame(picture.file, Math.max(0, t - picture.start), {
          width,
          signal,
          indexedMp4: true,
          fps: media.fps,
          log: options.log,
          lut: options.lut,
        });
      } catch (error) {
        signal.throwIfAborted();
        options.onFallback?.(
          media.id,
          `[media] frame_fallback media=${logId(media.id)} project=${logId(media.projectId)} reason=cached_preview: ${clip((error as Error)?.message ?? String(error))}`,
        );
      }
    } else wantSourceProxy(ctx, media.id, "frame"); // Its copy is made next, so the next frame reads that.
  }
  const indexedMp4 = !!media.previewClock && hasIndexedAvc(media);
  const decoder = await frameDecoder(ctx.settings().render.hwaccel, priority, pictureLane(ctx), cpuOnly);
  return ctx.render.extractFrame(file, t, {
    width,
    signal,
    indexedMp4,
    decoder,
    area: options.area,
    grid: options.grid,
    fps: media.fps,
    hdr: options.hdr,
    log: options.log,
    lut: options.lut,
    still,
  });
}
