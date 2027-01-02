/**
 * The graphics chip's decoder for HEVC originals on Windows (Direct3D 11) and Linux (VA-API), as VideoToolbox is on a
 * Mac and CUDA is beside an NVIDIA encoder. A 4K HEVC camera file decoded on the CPU keeps most of a laptop's cores
 * busy for each preview section; the chip's decoder does it beside them. Only HEVC: AVC decodes quickly on the CPU,
 * and a frame read back from the chip costs more than decoding it there.
 *
 * Try each Linux render node before switching to software. A failed attempt is remembered only after another
 * decoder succeeds, so a broken source can't disable hardware decoding for the rest of the session.
 */
import { existsSync, readdirSync } from "node:fs";
import { logReason, logRender, resolveFfmpeg, runCapture } from "./exec.js";

export type VaapiDecoder = { device: string; remaining: string[] };
export type PlatformDecoder = "d3d11va-hevc" | VaapiDecoder;

/** Keep the device order stable, including on machines with both integrated and discrete graphics. */
export function vaapiDevices(exists: (path: string) => boolean = existsSync,
  readdir: (path: string) => string[] = dir => readdirSync(dir)): string[] {
  const names = new Set(["renderD128"]);
  try {
    for (const name of readdir("/dev/dri")) if (/^renderD\d+$/.test(name)) names.add(name);
  } catch {
    // A sandbox may allow opening the default device but not listing its directory.
  }
  return [...names].sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)))
    .map(name => "/dev/dri/" + name).filter(path => exists(path));
}

const hwaccels = new Map<string, Promise<Set<string>>>();
const failed = new Set<string>();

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
  const want = platform === "win32" ? "d3d11va" : platform === "linux" ? "vaapi" : undefined;
  if (!want || !(await listed(resolveFfmpeg(ffmpegPath))).has(want)) return;
  if (want === "d3d11va") return failed.has("d3d11va-hevc") ? undefined : "d3d11va-hevc";
  return nextVaapiDecoder(vaapiDevices(exists));
}

export function nextVaapiDecoder(devices: string[]): VaapiDecoder | undefined {
  const [device, ...remaining] = devices.filter(path => !failed.has(path));
  return device ? { device, remaining } : undefined;
}

/** FFmpeg's input arguments for one. Frames come back to memory, as the filters that follow expect. */
export function platformDecodeArgs(decoder: PlatformDecoder): string[] {
  return decoder === "d3d11va-hevc" ? ["-hwaccel", "d3d11va"] : ["-hwaccel", "vaapi", "-hwaccel_device", decoder.device];
}

export function isPlatformDecoder(decoder: string | VaapiDecoder | undefined): decoder is PlatformDecoder {
  return decoder === "d3d11va-hevc" || typeof decoder === "object";
}

export function platformDecoderFailed(decoder: PlatformDecoder, error: unknown) {
  const key = typeof decoder === "string" ? decoder : decoder.device;
  if (failed.has(key)) return;
  failed.add(key);
  logRender(() => `[media] gpu_decode_off decoder=${key.replace(/-hevc$/, "")} why=render_failed error="${logReason(error, 160).replace(/"/g, "'")}"`);
}

/** For tests: forget a failure and the decoders listed. */
export function resetPlatformDecoder() {
  failed.clear();
  hwaccels.clear();
}
