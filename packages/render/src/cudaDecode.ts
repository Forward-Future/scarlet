/**
 * Which videos to hand to an NVIDIA GPU's decoder (CUDA), and which go straight to the CPU. Not part of the package's
 * entry point; `probe.ts` passes on what callers outside need.
 *
 * On 2026-11-29 an editor's Windows PC with an NVIDIA GPU tried CUDA for every frame, contact sheet, screen reading and
 * preview copy of their camera's recordings, and every one failed: about 2,600 times in one session, each a whole
 * FFmpeg run on a 13 GB file before the same work was done again on the CPU. Their camera records H.264 "High 4:2:2"
 * at 10 bits (`yuv422p10le`), which NVIDIA's decoders read only from the RTX 50 series on. FFmpeg then quietly decodes
 * on the CPU behind `-hwaccel cuda -hwaccel_output_format cuda`, and the GPU filters after it (`scale_cuda`) refuse the
 * frames: "Impossible to convert between the formats supported by the filter … and the filter 'auto_scale_0'".
 *
 * So a format the GPU can't read is tried once. When the CPU then reads the same file, the format goes to the CPU for
 * as long as the engine runs, and the log says so once. Codecs no NVIDIA decoder reads at all (ProRes, DNxHR) are
 * never tried. The rule is learned, not listed, so a newer GPU that does read 4:2:2 keeps decoding it.
 */
import { logReason, logRender } from "./exec.js";
import type { ProbeResult } from "./probe.js";

export type CudaFormat = Pick<ProbeResult, "videoCodec" | "videoProfile" | "pixFmt" | "width" | "height">;

/** Codecs NVIDIA's decoders read (NVDEC) and FFmpeg's CUDA decoding knows. Anything else decodes on the CPU behind it. */
const NVDEC_CODECS = new Set(["h264", "hevc", "av1", "vp8", "vp9", "mpeg1video", "mpeg2video", "mpeg4", "vc1", "wmv3", "mjpeg"]);

/** Formats CUDA failed on and the CPU then read, by `formatKey`, for as long as the engine runs. */
const failed = new Set<string>();
/** Formats already said in the log, so each is said once. */
const said = new Set<string>();

/** A format as a decoder sees it: codec, profile, pixel format, and whether it is over 4096 wide or high (H.264's limit). */
function formatKey(format: CudaFormat): string {
  const large = Math.max(format.width || 0, format.height || 0) > 4096;
  return [format.videoCodec ?? "", format.videoProfile ?? "", format.pixFmt ?? "", large ? "large" : ""].join("|");
}

/** A value for the log: a word as it is, anything else quoted with only the characters such names are made of. */
const value = (text: string) => /^[A-Za-z0-9._-]{1,48}$/.test(text) ? text : `"${text.replace(/[^A-Za-z0-9 :._+-]+/g, " ").trim().slice(0, 48)}"`;

/** The format as log fields: `codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160`. */
export function formatFields(format: CudaFormat): string {
  return [
    `codec=${value(format.videoCodec || "unknown")}`,
    ...(format.videoProfile ? [`profile=${value(format.videoProfile)}`] : []),
    ...(format.pixFmt ? [`pix_fmt=${value(format.pixFmt)}`] : []),
    `width=${format.width || 0}`, `height=${format.height || 0}`,
  ].join(" ");
}

function sayOnce(format: CudaFormat, why: string, error?: unknown) {
  const key = formatKey(format);
  if (said.has(key)) return;
  said.add(key);
  logRender(() => `[media] gpu_decode_off decoder=cuda why=${why} ${formatFields(format)}${error === undefined ? "" : ` error="${logReason(error, 160).replace(/"/g, "'")}"`}`);
}

/** Whether to hand this video to CUDA: a codec NVIDIA decodes, in a format it hasn't failed on since the engine started. */
export function cudaDecodes(format: CudaFormat): boolean {
  if (!format.videoCodec || !NVDEC_CODECS.has(format.videoCodec)) {
    sayOnce(format, "codec");
    return false;
  }
  return !failed.has(formatKey(format));
}

/**
 * CUDA failed on this format and the CPU then read the same file: later reads of the format go straight to the CPU.
 * Called only once the CPU read has worked, so a damaged file, which fails both ways, turns nothing off.
 */
export function cudaFailedOn(format: CudaFormat, error: unknown): void {
  const key = formatKey(format);
  if (failed.has(key)) return;
  failed.add(key);
  sayOnce(format, "failed", error);
}

/** Forget what was learned, as a fresh engine would. For tests. */
export function forgetCudaFormats(): void {
  failed.clear();
  said.clear();
}
