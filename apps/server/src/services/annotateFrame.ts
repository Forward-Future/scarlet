import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { isStillAsset, LOG_CONVERSION_REVISION, logConversionOf, resolveFfmpeg, resolveMediaFileAsync, runCapture } from "@scarlet/render";
import type { EditorMarkedFrame, PictureMark } from "@scarlet/shared";
import { timelineDuration } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, notFound } from "../errors.js";
import { clip, logId, throttledLog } from "../logText.js";
import { AnalysisCache } from "./analysisCache.js";
import { extractSourceFrameJpeg, extractTimelineFrameJpeg } from "./frameExtraction.js";
import { frameGoesToGpu, pictureLane } from "./pictureWork.js";
import { resolveTimeline } from "./timeline.js";

const INK_R = 244;
const INK_G = 241;
const INK_B = 233;
const NUMERAL_R = 20;
const NUMERAL_G = 19;
const NUMERAL_B = 18;
const SHADOW_MAX_ALPHA = 0.7;

const ANNOTATED_CACHE_BYTES = 24 * 1024 * 1024;
const caches = new WeakMap<Ctx, AnalysisCache<Buffer>>();

function annotatedCache(ctx: Ctx): AnalysisCache<Buffer> {
  let cache = caches.get(ctx);
  if (!cache) {
    cache = new AnalysisCache<Buffer>(png => png.length, ANNOTATED_CACHE_BYTES);
    caches.set(ctx, cache);
  }
  return cache;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(parts: readonly Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      c = CRC_TABLE[(c ^ part[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  if (data.length) Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32([typeBytes, data]), 8 + data.length);
  return out;
}

/** Encode an RGBA pixel buffer (`width * height * 4` bytes) into a standard 8-bit RGBA PNG. */
export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  if (width <= 0 || height <= 0 || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const stride = width * 4;
  if (rgba.length < stride * height) {
    throw new RangeError(`RGBA buffer too small: expected at least ${stride * height}, got ${rgba.length}`);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method

  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + stride);
    const src = y * stride;
    raw[dst] = 0; // filter None
    raw.set(rgba.subarray(src, src + stride), dst + 1);
  }
  const idat = deflateSync(raw, { level: 3 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Parse width and height from a JPEG's Start-Of-Frame marker. */
export function jpegDimensions(jpeg: Buffer): { width: number; height: number } {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error("Invalid JPEG image.");
  }
  let pos = 2;
  while (pos + 3 < jpeg.length) {
    while (pos < jpeg.length && jpeg[pos] === 0xff) pos++;
    if (pos >= jpeg.length) break;
    const marker = jpeg[pos]!;
    pos++;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 1 >= jpeg.length) break;
    const segLen = jpeg.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > jpeg.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = jpeg.readUInt16BE(pos + 3);
      const width = jpeg.readUInt16BE(pos + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    pos += segLen;
  }
  throw new Error("Could not read JPEG dimensions.");
}

/** Decode a JPEG buffer to raw RGBA pixels using Scarlet's resolved FFmpeg binary. */
export async function decodeJpegToRgba(jpeg: Buffer, signal?: AbortSignal): Promise<{ rgba: Buffer; width: number; height: number }> {
  const { width, height } = jpegDimensions(jpeg);
  const { stdout } = await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { stdin: jpeg, signal });
  const expected = width * height * 4;
  if (stdout.length !== expected) {
    throw new Error(`Decoded RGBA size mismatch: expected ${expected}, got ${stdout.length}`);
  }
  return { rgba: stdout, width, height };
}

type Segment = readonly [number, number, number, number];

// Normalized [0..1] x [0..1] vector polylines per digit so badge numbers scale crisply at any frame size.
const DIGIT_STROKES: Record<string, ReadonlyArray<ReadonlyArray<readonly [number, number]>>> = {
  "0": [[[0.5, 0.08], [0.74, 0.16], [0.82, 0.38], [0.82, 0.62], [0.74, 0.84], [0.5, 0.92], [0.26, 0.84], [0.18, 0.62], [0.18, 0.38], [0.26, 0.16], [0.5, 0.08]]],
  "1": [[[0.28, 0.24], [0.52, 0.08], [0.52, 0.92]], [[0.26, 0.92], [0.76, 0.92]]],
  "2": [[[0.2, 0.26], [0.32, 0.1], [0.54, 0.08], [0.74, 0.16], [0.8, 0.32], [0.7, 0.48], [0.2, 0.92], [0.82, 0.92]]],
  "3": [[[0.22, 0.2], [0.36, 0.08], [0.58, 0.08], [0.76, 0.18], [0.78, 0.32], [0.66, 0.46], [0.44, 0.48], [0.7, 0.54], [0.82, 0.7], [0.74, 0.88], [0.52, 0.92], [0.3, 0.88], [0.2, 0.78]]],
  "4": [[[0.66, 0.92], [0.66, 0.08], [0.16, 0.64], [0.84, 0.64]]],
  "5": [[[0.78, 0.08], [0.26, 0.08], [0.22, 0.44], [0.5, 0.38], [0.74, 0.46], [0.82, 0.66], [0.72, 0.86], [0.48, 0.92], [0.26, 0.86], [0.18, 0.76]]],
  "6": [[[0.74, 0.14], [0.56, 0.08], [0.32, 0.16], [0.2, 0.4], [0.2, 0.72], [0.32, 0.88], [0.54, 0.92], [0.76, 0.82], [0.82, 0.64], [0.7, 0.46], [0.48, 0.44], [0.26, 0.52], [0.2, 0.64]]],
  "7": [[[0.18, 0.08], [0.82, 0.08], [0.38, 0.92]]],
  "8": [
    [[0.5, 0.46], [0.3, 0.42], [0.22, 0.28], [0.3, 0.12], [0.5, 0.08], [0.7, 0.12], [0.78, 0.28], [0.7, 0.42], [0.5, 0.46]],
    [[0.5, 0.46], [0.28, 0.52], [0.18, 0.7], [0.28, 0.88], [0.5, 0.92], [0.72, 0.88], [0.82, 0.7], [0.72, 0.52], [0.5, 0.46]],
  ],
  "9": [[[0.26, 0.86], [0.44, 0.92], [0.68, 0.84], [0.8, 0.6], [0.8, 0.28], [0.68, 0.12], [0.46, 0.08], [0.24, 0.18], [0.18, 0.36], [0.3, 0.54], [0.52, 0.56], [0.74, 0.48], [0.8, 0.36]]],
};

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function blendOver(rgba: Uint8Array, offset: number, r: number, g: number, b: number, alpha: number): void {
  if (alpha <= 0) return;
  const inv = 1 - alpha;
  rgba[offset] = Math.round(rgba[offset]! * inv + r * alpha);
  rgba[offset + 1] = Math.round(rgba[offset + 1]! * inv + g * alpha);
  rgba[offset + 2] = Math.round(rgba[offset + 2]! * inv + b * alpha);
  const dstA = rgba[offset + 3]! / 255;
  rgba[offset + 3] = Math.round((dstA + (1 - dstA) * alpha) * 255);
}

function stampShapeDistance(
  inkMask: Uint8Array,
  shadowMask: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  signedDist: (px: number, py: number) => number,
  sigma: number,
  haloPad: number,
): void {
  for (let py = y0; py <= y1; py++) {
    const row = py * width;
    for (let px = x0; px <= x1; px++) {
      const d = signedDist(px + 0.5, py + 0.5);
      const idx = row + px;
      if (d < 0.5) {
        const inkCov = d <= -0.5 ? 255 : Math.round((0.5 - d) * 255);
        if (inkCov > inkMask[idx]!) inkMask[idx] = inkCov;
      }
      if (d < haloPad) {
        const edge = d <= 0 ? 0 : d;
        const sCov = Math.round(Math.exp(-(edge * edge) / (2 * sigma * sigma)) * 255);
        if (sCov > shadowMask[idx]!) shadowMask[idx] = sCov;
      }
    }
  }
}

function drawBadgeLabel(
  rgba: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  r: number,
  label: string,
): void {
  const fontH = Math.max(6, Math.round(r * 1.25));
  const digitW = fontH * 0.52;
  const gap = fontH * 0.12;
  const strokeHalf = Math.max(0.65, fontH * 0.095);
  const totalW = label.length * digitW + Math.max(0, label.length - 1) * gap;
  let cursorX = cx - totalW * 0.5;
  const topY = cy - fontH * 0.5;

  const segments: Segment[] = [];
  for (const ch of label) {
    const polylines = DIGIT_STROKES[ch];
    if (polylines) {
      for (const poly of polylines) {
        for (let k = 0; k < poly.length - 1; k++) {
          const [ax, ay] = poly[k]!;
          const [bx, by] = poly[k + 1]!;
          segments.push([
            cursorX + ax * digitW,
            topY + ay * fontH,
            cursorX + bx * digitW,
            topY + by * fontH,
          ]);
        }
      }
    }
    cursorX += digitW + gap;
  }
  if (!segments.length) return;

  const pad = strokeHalf + 1;
  const x0 = Math.max(0, Math.floor(cx - totalW * 0.5 - pad));
  const x1 = Math.min(width - 1, Math.ceil(cx + totalW * 0.5 + pad));
  const y0 = Math.max(0, Math.floor(topY - pad));
  const y1 = Math.min(height - 1, Math.ceil(topY + fontH + pad));

  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      let minDist = Infinity;
      for (const [sx1, sy1, sx2, sy2] of segments) {
        const d = distToSegment(px + 0.5, py + 0.5, sx1, sy1, sx2, sy2) - strokeHalf;
        if (d < minDist) minDist = d;
      }
      if (minDist < 0.5) {
        const cov = minDist <= -0.5 ? 1 : 0.5 - minDist;
        blendOver(rgba, (py * width + px) * 4, NUMERAL_R, NUMERAL_G, NUMERAL_B, cov);
      }
    }
  }
}

/**
 * Draw `marks` directly onto an RGBA pixel buffer in-place (`#f4f1e9` ink with dark shadow/halo,
 * and numbered `#141312` badges when `marks.length > 1`), matching `markedFrame.ts` proportions.
 */
export function drawMarksOnRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  marks: readonly PictureMark[],
): void {
  if (!marks.length || width <= 0 || height <= 0) return;
  if (rgba.length < width * height * 4) {
    throw new RangeError(`RGBA buffer too small: expected at least ${width * height * 4}, got ${rgba.length}`);
  }
  const line = Math.max(1.5, Math.max(width, height) / 320);
  const halfLine = line * 0.5;
  const blur = line * 1.5;
  const sigma = Math.max(0.75, blur * 0.55);
  const haloPad = Math.ceil(blur * 1.8 + 1);
  const numbered = marks.length > 1;
  const badgeR = line * (numbered ? 3.4 : 2.2);

  const inkMask = new Uint8Array(width * height);
  const shadowMask = new Uint8Array(width * height);

  const clampBox = (minX: number, minY: number, maxX: number, maxY: number) => [
    Math.max(0, Math.floor(minX)),
    Math.max(0, Math.floor(minY)),
    Math.min(width - 1, Math.ceil(maxX)),
    Math.min(height - 1, Math.ceil(maxY)),
  ] as const;

  marks.forEach((mark, index) => {
    const segments: Segment[] = [];
    const bx = mark.box.x * width;
    const by = mark.box.y * height;
    const bw = mark.box.w * width;
    const bh = mark.box.h * height;

    if (mark.kind === "box") {
      segments.push(
        [bx, by, bx + bw, by],
        [bx + bw, by, bx + bw, by + bh],
        [bx + bw, by + bh, bx, by + bh],
        [bx, by + bh, bx, by],
      );
    } else if (mark.kind === "draw" && mark.points?.length) {
      if (mark.points.length === 1) {
        const [px, py] = mark.points[0]!;
        segments.push([px * width, py * height, px * width, py * height]);
      } else {
        for (let k = 0; k < mark.points.length - 1; k++) {
          const [ax, ay] = mark.points[k]!;
          const [bxp, byp] = mark.points[k + 1]!;
          segments.push([ax * width, ay * height, bxp * width, byp * height]);
        }
      }
    }

    const hasCircle = mark.kind === "point" || numbered;
    let markMinX = Infinity;
    let markMinY = Infinity;
    let markMaxX = -Infinity;
    let markMaxY = -Infinity;

    const padSeg = halfLine + haloPad;
    for (const [sx1, sy1, sx2, sy2] of segments) {
      const [x0, y0, x1, y1] = clampBox(
        Math.min(sx1, sx2) - padSeg,
        Math.min(sy1, sy2) - padSeg,
        Math.max(sx1, sx2) + padSeg,
        Math.max(sy1, sy2) + padSeg,
      );
      if (x1 < x0 || y1 < y0) continue;
      markMinX = Math.min(markMinX, x0);
      markMinY = Math.min(markMinY, y0);
      markMaxX = Math.max(markMaxX, x1);
      markMaxY = Math.max(markMaxY, y1);
      stampShapeDistance(
        inkMask, shadowMask, width, x0, y0, x1, y1,
        (px, py) => distToSegment(px, py, sx1, sy1, sx2, sy2) - halfLine,
        sigma, haloPad,
      );
    }

    if (hasCircle) {
      const padCircle = badgeR + haloPad;
      const [x0, y0, x1, y1] = clampBox(bx - padCircle, by - padCircle, bx + padCircle, by + padCircle);
      if (x1 >= x0 && y1 >= y0) {
        markMinX = Math.min(markMinX, x0);
        markMinY = Math.min(markMinY, y0);
        markMaxX = Math.max(markMaxX, x1);
        markMaxY = Math.max(markMaxY, y1);
        stampShapeDistance(
          inkMask, shadowMask, width, x0, y0, x1, y1,
          (px, py) => Math.hypot(px - bx, py - by) - badgeR,
          sigma, haloPad,
        );
      }
    }

    if (markMaxX >= markMinX && markMaxY >= markMinY) {
      for (let py = markMinY; py <= markMaxY; py++) {
        const row = py * width;
        for (let px = markMinX; px <= markMaxX; px++) {
          const idx = row + px;
          const sCov = shadowMask[idx]!;
          const iCov = inkMask[idx]!;
          if (sCov === 0 && iCov === 0) continue;
          shadowMask[idx] = 0;
          inkMask[idx] = 0;
          const offset = idx * 4;
          if (sCov > 0) blendOver(rgba, offset, 0, 0, 0, (sCov / 255) * SHADOW_MAX_ALPHA);
          if (iCov > 0) blendOver(rgba, offset, INK_R, INK_G, INK_B, iCov / 255);
        }
      }
    }

    if (numbered) {
      drawBadgeLabel(rgba, width, height, bx, by + badgeR * 0.06, badgeR, String(index + 1));
    }
  });
}

/**
 * Extract the base frame at `markedFrame.time` (from `mediaId` or `version ?? project.head`),
 * draw `markedFrame.marks` on it, encode as PNG, and cache the result per context in a 24 MB LRU.
 */
export async function renderAnnotatedMarkedFrame(
  ctx: Ctx,
  projectId: string,
  markedFrame: EditorMarkedFrame,
  width = 1280,
  signal?: AbortSignal,
): Promise<Buffer> {
  const clampedWidth = Math.min(1920, Math.max(320, Math.round(width)));
  const project = ctx.repos.projects.get(projectId);
  if (!project) throw notFound(`project ${projectId}`);
  const fallbackLog = throttledLog(line => ctx.log(line));

  let keyIdentity: unknown[];
  let decodeBaseJpeg: (demand: AbortSignal) => Promise<Buffer>;

  if (markedFrame.mediaId) {
    const media = ctx.repos.projects.getMedia(markedFrame.mediaId);
    if (!media || media.projectId !== project.id) throw notFound(`media ${markedFrame.mediaId}`);
    if (media.kind === "audio") throw badRequest("no_video", "audio media has no frames");
    const still = isStillAsset(media);
    const t = still ? 0 : media.duration && media.duration > 0 ? Math.min(markedFrame.time, media.duration) : markedFrame.time;
    const file = await resolveMediaFileAsync(ctx.paths.media(project.id), media);
    const source = file ? await stat(file).catch(() => null) : null;
    if (!file || !source) throw notFound("source file");
    const color = media.color ?? (await ctx.render.probeMedia(file).catch(error => {
      fallbackLog(`color/${media.id}`, `[marks] color_probe_failed media=${logId(media.id)} project=${logId(project.id)}: ${clip((error as Error)?.message ?? String(error))}`);
      return undefined;
    }))?.color;
    const hdr = color?.hdr;
    const log = still ? undefined : logConversionOf(color);
    const cpuOnly = !!hdr || !!log || still;
    const gpu = await frameGoesToGpu(ctx.settings().render.hwaccel, false, cpuOnly);
    keyIdentity = [project.id, media.id, t, clampedWidth, markedFrame.marks, source.size, source.mtimeMs, media.hash ?? null, hdr ?? null, ...(log ? [log, LOG_CONVERSION_REVISION] : [])];
    decodeBaseJpeg = demand => {
      const active = AbortSignal.any([demand, ctx.projectSignal(project.id)]);
      return ctx.track(pictureLane(ctx).run(() => extractSourceFrameJpeg(ctx, media, file, t, clampedWidth, active, {
        preview: true,
        hdr,
        log,
        priority: false,
        onFallback: fallbackLog,
      }), { priority: false, signal: active, gpu }), project.id);
    };
  } else {
    const timeline = resolveTimeline(ctx, project, markedFrame.version);
    const versionKey = markedFrame.version && markedFrame.version !== "head" ? markedFrame.version : (project.head ?? "head");
    const { fps } = project.settings;
    const duration = timelineDuration(timeline);
    const frame = Math.min(Math.max(0, Math.ceil(duration * fps - 1e-6) - 1), Math.floor(markedFrame.time * fps + 1e-6));
    const range = { start: frame / fps, end: (frame + 1) / fps };
    keyIdentity = [
      project.id,
      versionKey,
      markedFrame.time,
      clampedWidth,
      markedFrame.marks,
      project.settings.width,
      project.settings.height,
      fps,
    ];
    decodeBaseJpeg = demand => {
      const active = AbortSignal.any([demand, ctx.projectSignal(project.id)]);
      return ctx.track(pictureLane(ctx).run(
        () => extractTimelineFrameJpeg(ctx, project, timeline, range, clampedWidth, active, { onFallback: fallbackLog }),
        { priority: false, signal: active },
      ), project.id);
    };
  }

  const cacheKey = createHash("sha256").update(JSON.stringify(keyIdentity)).digest("hex");
  return annotatedCache(ctx).get(cacheKey, async demand => {
    const active = AbortSignal.any([demand, ctx.projectSignal(project.id)]);
    const jpeg = await decodeBaseJpeg(active);
    active.throwIfAborted();
    const { rgba, width: imgWidth, height: imgHeight } = await decodeJpegToRgba(jpeg, active);
    drawMarksOnRgba(rgba, imgWidth, imgHeight, markedFrame.marks);
    return encodeRgbaToPng(rgba, imgWidth, imgHeight);
  }, { signal });
}
