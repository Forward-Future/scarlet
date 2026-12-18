/**
 * Input arguments shared by the commands that read a stretch of a media file. Not part of the package's entry point.
 */
import { availableParallelism } from "node:os";
import type { TimeRange } from "@scarlet/timeline";
import { LOCAL_MEDIA_INPUT, ffSeconds, ffmpegDecoders } from "./exec.js";
import type { ProbeResult } from "./probe.js";

/** Decode on an NVIDIA GPU and keep the frames there, for `scale_cuda` to work on before they come back to memory. */
export const CUDA_FRAMES_INPUT = ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"] as const;

// Frame threading can buffer a 64 MiB decoded 4K alpha picture for each core, per input.
// Decode slices of one picture in parallel instead. Keep the queue short even on large Macs.
export const PRORES_INPUT = ["-thread_type:v", "slice", "-threads:v", String(Math.min(8, availableParallelism()))] as const;

// The hardware already decodes in parallel. A large additional FFmpeg frame queue
// costs hundreds of MiB on each camera angle, even for a one-frame seek.
export const VIDEOTOOLBOX_INPUT = ["-hwaccel", "videotoolbox", "-threads:v", "2"] as const;

// Each tile of a photo gets a decoder. With a full set of threads apiece, one iPhone photo started 800 and took longer.
export const TILES_INPUT = ["-threads:v", "1"] as const;

/**
 * A see-through WebM keeps its transparency in a second picture beside the first. FFmpeg's own VP8 and VP9 decoders read
 * only the first and play the file solid. libvpx reads both. Nothing for any other file.
 */
export async function webmAlphaInput(probe: Pick<ProbeResult, "hasAlpha" | "videoCodec"> | undefined, ffmpegPath: string | undefined, warn: (message: string) => void): Promise<string[]> {
  const decoder = !probe?.hasAlpha ? undefined : probe.videoCodec === "vp9" ? "libvpx-vp9" : probe.videoCodec === "vp8" ? "libvpx" : undefined;
  if (!decoder) return [];
  // A build that can't be asked counts as able, so the render reports whatever stops it from running.
  const decoders = await ffmpegDecoders(ffmpegPath).catch(() => undefined);
  if (!decoders || decoders.has(decoder)) return ["-c:v", decoder];
  warn(`This copy of FFmpeg can’t read a WebM’s transparency (it has no ${decoder}), so the file plays solid.`);
  return [];
}

/** Open `file` at `range.start` and read for the length of `range`, as local media only. */
export function rangeInput(file: string, range: TimeRange): string[] {
  return ["-ss", ffSeconds(range.start), "-t", String(range.end - range.start), ...LOCAL_MEDIA_INPUT, "-i", file];
}
