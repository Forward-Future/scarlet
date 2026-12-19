import { clipEnd, macHdrMbps, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { resolve } from "node:path";
import { FFMPEG_BASE_ARGS, FfmpegError, ffmpegEncoders, fnum, MissingFilterError, resolveFfmpeg, runCapture } from "./exec.js";
import { nativeFrameBinary } from "./nativeFrames.js";
import { transferTag } from "./hdrConversion.js";
import type { HdrTransfer } from "./hdr.js";
import type { VideoEncoder } from "./encoder.js";
import type { RenderOptions } from "./render.js";
import { isMovingAsset, probeMedia } from "./probe.js";

// Earlier HDR pictures could pass masks and rounded corners through an 8-bit alpha merge (v2), drew an HDR clip's grade
// or look on its HDR values rather than on the SDR picture it was made on (v3), and lost their finer shades around a
// transition, under a blended layer and in a clip with a shadow or a blurred region (v4).
const HDR_PICTURE_REVISION = "-v4";

interface MacExport {
  width: number;
  height: number;
  warn: (message: string) => void;
}

function hevcMetadata(hdr: HdrTransfer) {
  // VideoToolbox can omit the transfer tag even with -color_trc. Write it into the HEVC stream as well.
  return "hevc_metadata=colour_primaries=9:transfer_characteristics=" + (hdr === "hlg" ? 18 : 16) + ":matrix_coefficients=9";
}
function hevcTags(hdr: HdrTransfer, tags: string[]) {
  return ["-tag:v", "hvc1", "-bsf:v", hevcMetadata(hdr), ...tags];
}

// All sections, including FFmpeg fallbacks, must share the same picture
// order. Native sessions emit one in-order sample per input frame.
function macMovie(encoder: VideoEncoder, opts: RenderOptions, bitrate: number): VideoEncoder {
  const transfer = encoder.hdr;
  if (!transfer || encoder.name !== "hevc_videotoolbox" || process.platform !== "darwin" || process.arch !== "arm64" ||
      opts.engine !== "scarlet" || opts.softwareDecode || opts.hwaccel === "none" || !nativeFrameBinary()) return encoder;
  return { ...encoder, args: [...encoder.args, "-bf", "0"], nativeHdr: { transfer, bitrate, metadata: hevcMetadata(transfer) } };
}

/** Decide once for the entire video, including any SDR-only sections. Unused files and audio-only clips don't count. */
export async function hdrEncoder(project: Project, timeline: Timeline, opts: RenderOptions, range?: TimeRange,
  macExport?: MacExport): Promise<VideoEncoder | undefined> {
  const preview = opts.hdrPreview && opts.quality === "preview" && opts.exportHeight === undefined;
  if (!preview && (!opts.best || opts.quality !== "delivery")) return;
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
  if (!hdr) {
    if (preview) throw new Error("No visible HDR footage in this edit.");
    return;
  }
  const tags = ["-color_primaries", "bt2020", "-color_trc", transferTag(hdr), "-colorspace", "bt2020nc", "-color_range", "tv"];
  if (!preview && macExport && process.platform === "darwin" && (!opts.hwaccel || opts.hwaccel === "auto" || opts.hwaccel === "videotoolbox")) {
    const { width, height } = macExport;
    const { fps } = project.settings;
    const bin = resolveFfmpeg(opts.ffmpegPath);
    const name = "hevc_videotoolbox";
    // About 80 Mb/s at UHD 60. Size the target for the selected resolution, including portrait exports.
    const mbps = macHdrMbps(width, height, fps);
    const rate = mbps + "M";
    const args = ["-allow_sw", "0", "-profile:v", "main10", "-b:v", rate, "-g", String(Math.max(1, Math.round(fps * 2))), ...hevcTags(hdr, tags)];
    try {
      // A listed encoder can lack P010 or fail to open a session at the requested size on this Mac.
      const { stdout } = await runCapture(bin, ["-hide_banner", "-h", "encoder=" + name], { signal: opts.signal });
      if (/\bp010le\b/.test(stdout.toString())) {
        await runCapture(bin, [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i", `color=s=${width}x${height}:r=${fnum(fps)}`,
          "-frames:v", "1", "-c:v", name, ...args, "-pix_fmt", "p010le", "-f", "null", "-"], { signal: opts.signal });
        return macMovie({ name, args, hdr, pixelFormat: "p010le", cacheKey: name + "-delivery-" + rate + "-" + hdr + HDR_PICTURE_REVISION }, opts, mbps * 1e6);
      }
    } catch (error) {
      if (opts.signal?.aborted || !(error instanceof FfmpegError)) throw error;
    }
    macExport.warn("This Mac couldn’t start a 10-bit HDR encode. Using software for this export.");
  }
  if (preview && opts.hwaccel !== "none") {
    const available = await ffmpegEncoders(resolveFfmpeg(opts.ffmpegPath));
    const device = !opts.hwaccel || opts.hwaccel === "auto"
      ? process.platform === "darwin" ? "videotoolbox" : ["nvenc", "qsv", "amf"].find(d => available.has("hevc_" + d))
      : opts.hwaccel;
    const name = "hevc_" + device;
    if (device && available.has(name)) {
      const args = ["-profile:v", "main10", "-b:v", "6M", ...hevcTags(hdr, tags)];
      return macMovie({ name, args, hdr, pixelFormat: "p010le", cacheKey: name + "-preview-" + hdr + HDR_PICTURE_REVISION }, opts, 6e6);
    }
  }
  // Check the actual encoder before starting. Some FFmpeg builds silently substitute 8 bits for an unsupported format.
  const supports10Bit = async (encoder: string) => {
    const { stdout } = await runCapture(resolveFfmpeg(opts.ffmpegPath), ["-hide_banner", "-h", "encoder=" + encoder], { signal: opts.signal });
    return /\byuv420p10le\b/.test(stdout.toString());
  };
  const hevc = await supports10Bit("libx265");
  if (preview) {
    if (!hevc) throw new MissingFilterError("10-bit HEVC", "This computer can’t make an HDR preview.");
    const args = ["-preset", "ultrafast", "-crf", "22", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=2:frame-threads=2", ...tags];
    return { name: "libx265", args, hdr, pixelFormat: "yuv420p10le", cacheKey: "libx265-preview-" + hdr + HDR_PICTURE_REVISION };
  }
  const name = hevc ? "libx265" : await supports10Bit("libx264") ? "libx264" : undefined;
  if (!name) throw new MissingFilterError("10-bit encoder", "This FFmpeg can’t export 10-bit HDR. Install FFmpeg with 10-bit x265 or choose High for an SDR export.");
  const args = name === "libx265"
    ? ["-preset", "medium", "-crf", "14", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=4"]
    : ["-preset", "slow", "-crf", "10", "-profile:v", "high10"];
  args.push(...tags);
  return { name, args, hdr, pixelFormat: "yuv420p10le", cacheKey: name + "-10bit-" + hdr + HDR_PICTURE_REVISION };
}
