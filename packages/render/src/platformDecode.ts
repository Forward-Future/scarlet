/**
 * The graphics chip's decoder for HEVC originals on Windows (Direct3D 11) and Linux (VA-API), as VideoToolbox is on a
 * Mac and CUDA is beside an NVIDIA encoder. A 4K HEVC camera file decoded on the CPU keeps most of a laptop's cores
 * busy for each preview section; the chip's decoder does it beside them. Only HEVC: AVC decodes quickly on the CPU,
 * and a frame read back from the chip costs more than decoding it there.
 *
 * FFmpeg falls back to its own decoder for a stream the chip can't read. A computer where the chip can't be opened at
 * all fails the render, which `renderRange` retries on the CPU; then the engine stops asking (`platformDecoderFailed`)
 * and says so once in the log.
 */
import { existsSync } from "node:fs";
import { logReason, logRender, resolveFfmpeg, runCapture } from "./exec.js";

export type PlatformDecoder = "d3d11va-hevc" | "vaapi-hevc";

/** The render node VA-API opens. A computer without one has no chip VA-API can use. */
const VAAPI_DEVICE = "/dev/dri/renderD128";

const hwaccels = new Map<string, Promise<Set<string>>>();
let failed = false;

/** The hardware decoders this FFmpeg build lists (`ffmpeg -hwaccels`), asked once per binary. */
function listedHwaccels(bin: string): Promise<Set<string>> {
  let listed = hwaccels.get(bin);
  if (!listed) {
    listed = runCapture(bin, ["-hide_banner", "-hwaccels"])
      .then(result => new Set(result.stdout.toString("utf8").split(/\r?\n/).map(line => line.trim()).filter(line => /^[a-z0-9_]{2,24}$/.test(line))))
      .catch(() => new Set<string>());
    hwaccels.set(bin, listed);
  }
  return listed;
}

/** The decoder to read HEVC originals with on this computer, if it has one FFmpeg can use. */
export async function platformDecoder(ffmpegPath?: string, platform: string = process.platform,
  exists: (path: string) => boolean = existsSync, listed: (bin: string) => Promise<Set<string>> = listedHwaccels): Promise<PlatformDecoder | undefined> {
  if (failed) return;
  const want = platform === "win32" ? "d3d11va" : platform === "linux" && exists(VAAPI_DEVICE) ? "vaapi" : undefined;
  if (!want || !(await listed(resolveFfmpeg(ffmpegPath))).has(want)) return;
  return want === "d3d11va" ? "d3d11va-hevc" : "vaapi-hevc";
}

/** FFmpeg's input arguments for one. Frames come back to memory, as the filters that follow expect. */
export function platformDecodeArgs(decoder: PlatformDecoder): string[] {
  return decoder === "d3d11va-hevc" ? ["-hwaccel", "d3d11va"] : ["-hwaccel", "vaapi", "-hwaccel_device", VAAPI_DEVICE];
}

export function isPlatformDecoder(decoder: string | undefined): decoder is PlatformDecoder {
  return decoder === "d3d11va-hevc" || decoder === "vaapi-hevc";
}

/** A render with it failed and succeeded on the CPU: the engine reads every original on the CPU from now on. */
export function platformDecoderFailed(decoder: PlatformDecoder, error: unknown) {
  if (failed) return;
  failed = true;
  logRender(() => `[media] gpu_decode_off decoder=${decoder.replace(/-hevc$/, "")} why=render_failed error="${logReason(error, 160).replace(/"/g, "'")}"`);
}

/** For tests: forget a failure and the decoders listed. */
export function resetPlatformDecoder() {
  failed = false;
  hwaccels.clear();
}
