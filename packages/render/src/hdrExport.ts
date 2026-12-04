import { clipEnd, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { resolve } from "node:path";
import { MissingFilterError, resolveFfmpeg, runCapture } from "./exec.js";
import { transferTag } from "./hdrConversion.js";
import type { HdrTransfer } from "./hdr.js";
import type { VideoEncoder } from "./encoder.js";
import type { RenderOptions } from "./render.js";
import { isMovingAsset, probeMedia } from "./probe.js";

/** Decide once for the entire export, including any SDR-only sections. Unused files and audio-only clips don't count. */
export async function originalHdrEncoder(project: Project, timeline: Timeline, opts: RenderOptions, range?: TimeRange): Promise<VideoEncoder | undefined> {
  if (!opts.best || opts.quality !== "delivery") return;
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const seen = new Set<string>();
  let hdr: HdrTransfer | undefined;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity === 0 || seen.has(clip.mediaId) ||
          (range && (clip.timelineIn >= range.end || clipEnd(clip) <= range.start))) continue;
      seen.add(clip.mediaId);
      const asset = media.get(clip.mediaId);
      if (!asset || !isMovingAsset(asset)) continue;
      const color = asset.color ?? (opts.probes?.get(asset.id) ?? await probeMedia(resolve(opts.mediaRoot, asset.path), {
        signal: opts.signal, ffprobePath: opts.ffprobePath, imported: asset,
      })).color;
      if (color?.hdr) {
        hdr = color.hdr;
        break;
      }
    }
    if (hdr) break;
  }
  if (!hdr) return;
  // Check the actual encoder before starting. Some FFmpeg builds silently substitute 8 bits for an unsupported format.
  const supports10Bit = async (encoder: string) => {
    const { stdout } = await runCapture(resolveFfmpeg(opts.ffmpegPath), ["-hide_banner", "-h", "encoder=" + encoder], { signal: opts.signal });
    return /\byuv420p10le\b/.test(stdout.toString());
  };
  const name = await supports10Bit("libx265") ? "libx265" : await supports10Bit("libx264") ? "libx264" : undefined;
  if (!name) throw new MissingFilterError("10-bit encoder", "This FFmpeg can’t export 10-bit HDR. Install FFmpeg with 10-bit x265 or choose High for an SDR export.");
  const args = name === "libx265"
    ? ["-preset", "medium", "-crf", "14", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=4"]
    : ["-preset", "slow", "-crf", "10", "-profile:v", "high10"];
  args.push("-color_primaries", "bt2020", "-color_trc", transferTag(hdr), "-colorspace", "bt2020nc", "-color_range", "tv");
  return { name, args, hdr, pixelFormat: "yuv420p10le", cacheKey: name + "-10bit-" + hdr + "-v1" };
}
