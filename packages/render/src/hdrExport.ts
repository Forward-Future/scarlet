import { clipEnd, macHdrMbps, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { resolve } from "node:path";
import { FFMPEG_BASE_ARGS, FfmpegError, canStripDoviRpu, ffmpegEncoders, fnum, MissingFilterError, resolveFfmpeg, runCapture } from "./exec.js";
import { nativeFrameBinary } from "./nativeFrames.js";
import { transferTag } from "./hdrConversion.js";
import type { HdrTransfer } from "./hdr.js";
import type { VideoEncoder } from "./encoder.js";
import type { RenderOptions } from "./render.js";
import { isMovingAsset, probeMedia, type ProbeResult } from "./probe.js";

// Earlier HDR pictures could pass masks and rounded corners through an 8-bit alpha merge (v2), drew an HDR clip's grade
// or look on its HDR values rather than on the SDR picture it was made on (v3), lost their finer shades around a
// transition, under a blended layer and in a clip with a shadow or a blurred region (v4), and dropped matching ambient
// viewing environment (`amve`) metadata while leaving orphan Dolby Vision RPU side data in HEVC packets (v5).
export const HDR_PICTURE_REVISION = "-v5";

interface MacExport {
  width: number;
  height: number;
  warn: (message: string) => void;
}

function rational(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const parts = value.split("/");
  if (parts.length === 1) {
    const n = Number(parts[0]);
    return Number.isFinite(n) ? n : undefined;
  }
  if (parts.length === 2) {
    const n = Number(parts[0]), d = Number(parts[1]);
    return Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : undefined;
  }
  return undefined;
}

/** ISO/IEC 23001-8 `amve` payload (8 bytes, lowercase hex) from a probe's video stream side data, when present. */
export function ambientViewingOf(probe: ProbeResult | undefined): string | undefined {
  const raw = probe?.raw as { streams?: Array<{ codec_type?: string; disposition?: { attached_pic?: number }; side_data_list?: Array<Record<string, unknown>> }> } | undefined;
  const video = raw?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const entry = video?.side_data_list?.find(d => /^ambient viewing environment$/i.test(String(d.side_data_type ?? "")));
  if (!entry) return undefined;
  const lum = rational(entry.ambient_illuminance);
  const x = rational(entry.ambient_light_x);
  const y = rational(entry.ambient_light_y);
  if (lum === undefined || x === undefined || y === undefined) return undefined;
  const illuminance = Math.round(lum * 10_000);
  const lightX = Math.round(x * 50_000);
  const lightY = Math.round(y * 50_000);
  if (!(illuminance > 0 && illuminance <= 0xffffffff && lightX >= 0 && lightX <= 50_000 && lightY >= 0 && lightY <= 50_000)) return undefined;
  const payload = Buffer.allocUnsafe(8);
  payload.writeUInt32BE(illuminance, 0);
  payload.writeUInt16BE(lightX, 4);
  payload.writeUInt16BE(lightY, 6);
  return payload.toString("hex");
}

function hevcMetadata(hdr: HdrTransfer) {
  // VideoToolbox can omit the transfer tag even with -color_trc. Write it into the HEVC stream as well.
  return "hevc_metadata=colour_primaries=9:transfer_characteristics=" + (hdr === "hlg" ? 18 : 16) + ":matrix_coefficients=9";
}
function hevcTags(hdr: HdrTransfer, tags: string[], stripDovi: boolean) {
  // Re-encoded HLG outputs omit the Dolby Vision configuration box (`dvvC`), so drop orphan per-frame RPUs copied from the source.
  return ["-tag:v", "hvc1", "-bsf:v", hevcMetadata(hdr) + (stripDovi ? ",dovi_rpu=strip=1" : ""), ...tags];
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
  let ambient: string | undefined;
  let ambientMixed = false;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity === 0 || seen.has(clip.mediaId) ||
          (range && (clip.timelineIn >= range.end || clipEnd(clip) <= range.start))) continue;
      seen.add(clip.mediaId);
      const asset = media.get(clip.mediaId);
      if (!asset || !isMovingAsset(asset)) continue;
      const cached = opts.probes?.get(asset.id);
      const probed = cached ?? (!asset.color
        ? await probeMedia(resolve(opts.mediaRoot, asset.path), {
            signal: opts.signal, ffprobePath: opts.ffprobePath, imported: asset,
          })
        : undefined);
      if (probed && !cached) opts.probes?.set(asset.id, probed);
      const color = asset.color ?? probed?.color;
      if (!color?.hdr) continue;
      if (!hdr) hdr = color.hdr;
      if (hdr !== "hlg" || color.hdr !== "hlg" || ambientMixed) {
        ambientMixed = true;
        break;
      }
      let details = probed;
      if (!details && color.sdrLook === "iphone") {
        details = await probeMedia(resolve(opts.mediaRoot, asset.path), {
          signal: opts.signal, ffprobePath: opts.ffprobePath, imported: asset,
        }).catch(() => { opts.signal?.throwIfAborted(); return undefined; });
        if (details) opts.probes?.set(asset.id, details);
      }
      const found = ambientViewingOf(details);
      if (!found || (ambient !== undefined && ambient !== found)) ambientMixed = true;
      else ambient = found;
    }
    if (hdr && (hdr !== "hlg" || ambientMixed)) break;
  }
  if (!hdr) {
    if (preview) throw new Error("No visible HDR footage in this edit.");
    return;
  }
  const ambientViewing = hdr === "hlg" && !ambientMixed ? ambient : undefined;
  const withAmbient = (encoder: VideoEncoder): VideoEncoder =>
    ambientViewing && encoder.name !== "libx264"
      ? { ...encoder, ambientViewing, cacheKey: encoder.cacheKey + "-amve-" + ambientViewing }
      : encoder;
  const stripDovi = await canStripDoviRpu(opts.ffmpegPath);
  const doviArgs = stripDovi ? ["-bsf:v", "dovi_rpu=strip=1"] : [];
  const tags = ["-color_primaries", "bt2020", "-color_trc", transferTag(hdr), "-colorspace", "bt2020nc", "-color_range", "tv"];
  if (!preview && macExport && process.platform === "darwin" && (!opts.hwaccel || opts.hwaccel === "auto" || opts.hwaccel === "videotoolbox")) {
    const { width, height } = macExport;
    const { fps } = project.settings;
    const bin = resolveFfmpeg(opts.ffmpegPath);
    const name = "hevc_videotoolbox";
    // About 80 Mb/s at UHD 60. Size the target for the selected resolution, including portrait exports.
    const mbps = macHdrMbps(width, height, fps);
    const rate = mbps + "M";
    const args = ["-allow_sw", "0", "-profile:v", "main10", "-b:v", rate, "-g", String(Math.max(1, Math.round(fps * 2))), ...hevcTags(hdr, tags, stripDovi)];
    try {
      // A listed encoder can lack P010 or fail to open a session at the requested size on this Mac.
      const { stdout } = await runCapture(bin, ["-hide_banner", "-h", "encoder=" + name], { signal: opts.signal });
      if (/\bp010le\b/.test(stdout.toString())) {
        await runCapture(bin, [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i", `color=s=${width}x${height}:r=${fnum(fps)}`,
          "-frames:v", "1", "-c:v", name, ...args, "-pix_fmt", "p010le", "-f", "null", "-"], { signal: opts.signal });
        return withAmbient(macMovie({ name, args, hdr, pixelFormat: "p010le", cacheKey: name + "-delivery-" + rate + "-" + hdr + HDR_PICTURE_REVISION }, opts, mbps * 1e6));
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
      const args = ["-profile:v", "main10", "-b:v", "6M", ...hevcTags(hdr, tags, stripDovi)];
      return withAmbient(macMovie({ name, args, hdr, pixelFormat: "p010le", cacheKey: name + "-preview-" + hdr + HDR_PICTURE_REVISION }, opts, 6e6));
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
    const args = ["-preset", "ultrafast", "-crf", "22", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=2:frame-threads=2", ...doviArgs, ...tags];
    return withAmbient({ name: "libx265", args, hdr, pixelFormat: "yuv420p10le", cacheKey: "libx265-preview-" + hdr + HDR_PICTURE_REVISION });
  }
  const name = hevc ? "libx265" : await supports10Bit("libx264") ? "libx264" : undefined;
  if (!name) throw new MissingFilterError("10-bit encoder", "This FFmpeg can’t export 10-bit HDR. Install FFmpeg with 10-bit x265 or choose High for an SDR export.");
  const args = name === "libx265"
    ? ["-preset", "medium", "-crf", "14", "-profile:v", "main10", "-tag:v", "hvc1", "-x265-params", "log-level=error:pools=4", ...doviArgs]
    : ["-preset", "slow", "-crf", "10", "-profile:v", "high10"];
  args.push(...tags);
  return withAmbient({ name, args, hdr, pixelFormat: "yuv420p10le", cacheKey: name + "-10bit-" + hdr + HDR_PICTURE_REVISION });
}
