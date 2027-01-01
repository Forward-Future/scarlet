/**
 * The folder an editor takes to DaVinci Resolve, Final Cut Pro or Premiere Pro: timeline files, the captions, a Read me
 * and a copy of the footage. The engine says what goes in it; the desktop app writes it where the editor chose.
 */
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { cachedMediaHeaders, extractFrame, isLinkedMedia, isStillAsset, LOCAL_MEDIA_INPUT, removeTemporary, renameWithRetry, resolveMediaFileAsync, restoredTransitionFile, toneMapRevision, type FfprobeOutput } from "@scarlet/render";
import {
  captionTracks, exactRate, fitExportName, handoffFileNames, handoffLosses, handoffRateWarnings, handoffReadMe, isDropFrameRate,
  styledCaptionFile, parseColor, timecodeFrames, timelineDuration, timelineToSrt, timeReferenceStart, toFcpxml, toOtio, toPremiereXml, usedMedia, type HandoffSource, type Project, type Timeline,
} from "@scarlet/timeline";
import type { HandoffFile, HandoffResponse } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { clip, humanDuration, logId } from "../logText.js";
import { ffmpeg, ffprobe } from "../render/ffmpeg.js";
import { handoffAudio } from "./handoffAudio.js";
import { safeFileName } from "./fileName.js";
import { getTransitionPack } from "./transitions.js";

export const HandoffRequest = z.object({
  folder: z.string().min(1).max(4096),
  includeProcessedAudio: z.boolean().optional(),
});

/** What another app needs to know about a file that Scarlet's own record leaves out: its timecode and its sound. */
async function probeForHandoff(file: string, info: BigIntStats, signal?: AbortSignal, unreadable?: (reason: string) => void) {
  signal?.throwIfAborted();
  try {
    let json = cachedMediaHeaders(file, info);
    if (!json?.format || !json.streams?.length) {
      // As every other read of the editor's media: local files of the media formats only, never a playlist or a list.
      const out = await ffprobe(["-print_format", "json", "-show_format", "-show_streams", ...LOCAL_MEDIA_INPUT, file], { signal });
      json = JSON.parse(out.toString("utf8")) as FfprobeOutput;
    }
    const streams = json.streams ?? [];
    const audio = streams.filter(s => s.codec_type === "audio");
    const video = streams.find(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
    const timecode = streams.find(s => s.codec_type === "data" && s.tags?.timecode)?.tags?.timecode ?? video?.tags?.timecode ??
      json.format?.tags?.timecode;
    // A recorder writes when its sound starts in the WAV's Broadcast header instead.
    const timeReference = timecode || json.format?.format_name !== "wav" ? undefined : Number(json.format.tags?.time_reference);
    return { timecode, timeReference, audioStreams: audio.length, channels: audio[0]?.channels, sampleRate: Number(audio[0]?.sample_rate) || undefined,
      audioStreamChannels: audio.map(stream => stream.channels || 2) };
  } catch (error) {
    signal?.throwIfAborted();
    // A file ffprobe can't read still goes in the folder; it starts at zero.
    unreadable?.((error as Error)?.message ?? String(error));
    return { audioStreams: undefined, channels: undefined, sampleRate: undefined, timecode: undefined, timeReference: undefined };
  }
}

/** A frame-sized PNG of one colour, for a solid colour clip: every app reads a still, and none shares a solid generator. */
async function solidPng(color: string, width: number, height: number, signal?: AbortSignal): Promise<Buffer> {
  const { color: c, alpha } = parseColor(color)!;
  return ffmpeg(["-f", "lavfi", "-i", `color=c=${c}@${alpha}:s=${width}x${height},format=rgba`, "-frames:v", "1", "-pix_fmt", "rgba",
    "-f", "image2pipe", "-c:v", "png", "pipe:1"], { signal });
}

/**
 * Everything the hand-off folder holds. `folder` is where the desktop app will write it, so the timeline files can
 * link the copies by their full path, which every app opens without asking.
 */
export async function buildHandoff(ctx: Ctx, project: Project, timeline: Timeline, folder: string,
  signal?: AbortSignal, includeProcessedAudio = false): Promise<HandoffResponse> {
  // The folder is on the computer that asked. A linked one can run another system, so its path goes by its own rules.
  const paths = posix.isAbsolute(folder) ? posix : win32;
  if (!paths.isAbsolute(folder)) throw badRequest("handoff_folder", "Choose where to save the folder.");
  const started = Date.now();
  let unreadable = 0, stillsMade = 0;
  const base = handoffFileNames([paths.basename(folder) || project.name || "Scarlet"])[0]!;
  const assets = usedMedia(project, timeline);
  const colors = [...new Set(timeline.tracks.flatMap(track => track.clips.flatMap(clip => clip.kind === "color" && parseColor(clip.color) ? [clip.color] : [])))];
  const packIds = [...new Set(timeline.tracks.flatMap(track => track.clips.flatMap(clip =>
    clip.kind === "media" && clip.transitionIn?.type === "pack" && clip.transitionIn.packId ? [clip.transitionIn.packId] : [])))];
  const packs = [];
  for (const id of packIds) {
    const file = await restoredTransitionFile(ctx.paths.media(project.id), id);
    const hit = file ? { file, pack: { fileName: basename(file), name: id, path: basename(file) } } : getTransitionPack(ctx, id);
    if (hit) packs.push(hit);
  }
  const holds = timeline.tracks.flatMap(track => track.kind !== "video" || track.hidden ? [] :
    track.clips.flatMap(c => c.kind === "media" && c.enabled && c.freezeFrame ? [c] : []));
  const names = handoffFileNames([
    ...assets.map(a => extname(a.name) ? a.name : `${a.name}${extname(a.path)}`),
    ...colors.map(color => `Solid ${color.replace(/^#/, "")}.png`),
    ...packs.map(({ pack }) => extname(pack.fileName) ? pack.fileName : `${pack.name}${extname(pack.path)}`),
    ...holds.map((_, i) => `Freeze ${i + 1}.png`),
  ]);
  const fileUrl = (path: string) => pathToFileURL(paths.join(folder, path), { windows: paths === win32 }).href;
  const mediaUrl = (name: string) => fileUrl(`Media/${name}`);
  const files: HandoffFile[] = [];
  const sources = new Map<string, HandoffSource>();
  const root = ctx.paths.media(project.id);
  for (const [i, asset] of assets.entries()) {
    const file = await resolveMediaFileAsync(root, asset, signal, { retryMissing: true });
    const info = file ? await stat(file, { bigint: true }).catch(() => undefined) : undefined;
    if (!file || !info) {
      throw badRequest("handoff_media_missing", isLinkedMedia(asset)
        ? `Scarlet can’t find “${asset.name}” — it may have been moved, renamed, or its drive unplugged. Open Media to locate it.`
        : `“${asset.name}” isn't in the project's media any more.`);
    }
    const size = Number(info.size);
    const probed = await probeForHandoff(file, info, signal, reason => {
      unreadable++;
      ctx.log(`[export] hand-off of ${logId(project.id)}: ffprobe couldn’t read ${logId(asset.id)}, so it starts at zero: ${clip(reason)}`);
    });
    const rate = asset.kind === "video" || asset.kind === "graphic" ? exactRate(asset.fps ?? project.settings.fps).rate : undefined;
    const tcRate = rate ?? exactRate(project.settings.fps).rate;
    const frames = probed.timecode ? timecodeFrames(probed.timecode, tcRate) : undefined;
    sources.set(asset.id, {
      url: mediaUrl(names[i]!), fileName: names[i]!,
      timecode: frames !== undefined ? { frames, rate: tcRate, dropFrame: /[;,]/.test(probed.timecode!) && isDropFrameRate(tcRate) }
        : probed.timeReference && probed.sampleRate ? timeReferenceStart(probed.timeReference, probed.sampleRate, tcRate) : undefined,
      rate, width: asset.width, height: asset.height,
      hasVideo: asset.kind !== "audio",
      // A transparent movie is kept as a graphic, and it can have sound of its own.
      hasAudio: asset.kind === "audio" || (asset.kind === "video" && asset.hasAudio !== false) ||
        (asset.kind === "graphic" && (asset.hasAudio ?? !!probed.audioStreams)),
      audioChannels: probed.channels, audioRate: probed.sampleRate, audioStreams: probed.audioStreams, audioStreamChannels: probed.audioStreamChannels,
      duration: asset.duration ?? 0, still: isStillAsset(asset) || (asset.kind === "graphic" && !asset.duration),
    });
    files.push({ path: `Media/${names[i]}`, source: file, size });
  }

  // Solid colour clips become stills of their colour.
  const colorStills = new Map<string, HandoffSource>();
  const { width, height } = project.settings;
  for (const [i, color] of colors.entries()) {
    const name = names[assets.length + i]!;
    colorStills.set(color, { url: mediaUrl(name), fileName: name, hasVideo: true, hasAudio: false, width, height, duration: 0, still: true });
    // Kept in the library's temporary folder, where the desktop app copies from; the same colour and size reuse it.
    const still = join(ctx.paths.tmp, "handoff", `${Buffer.from(`rgba:${color}:${width}x${height}`).toString("hex")}.png`);
    const size = await stat(still).then(s => s.size, async () => {
      await mkdir(join(ctx.paths.tmp, "handoff"), { recursive: true });
      const png = await solidPng(color, width, height, signal);
      stillsMade++;
      const staged = `${still}.${randomUUID()}.part`;
      try {
        await writeFile(staged, png);
        await renameWithRetry(staged, still, signal);
      } finally {
        await removeTemporary(staged);
      }
      return png.length;
    });
    files.push({ path: `Media/${name}`, source: still, size });
  }

  // Imported transition pack files are copied into Media so editors can drop them onto the join in DaVinci Resolve.
  for (const [i, { file }] of packs.entries()) {
    const name = names[assets.length + colors.length + i]!;
    const size = await stat(file).then(s => s.size, () => undefined);
    if (size === undefined) continue;
    files.push({ path: `Media/${name}`, source: file, size });
  }

  const freezes = new Map<string, HandoffSource>();
  for (const [i, hold] of holds.entries()) {
    const source = sources.get(hold.mediaId);
    if (!source || source.still) continue;
    const file = files[assets.findIndex(a => a.id === hold.mediaId)]!;
    if (!("source" in file)) throw badRequest("missing_freeze", "Missing freeze frame source.");
    const name = names[assets.length + colors.length + packs.length + i]!;
    const info = await stat(file.source, { bigint: true });
    const asset = assets.find(a => a.id === hold.mediaId)!;
    const { hdr, sdrLook } = asset.color ?? {};
    const key = createHash("sha256").update(JSON.stringify(["on-screen", file.source, String(info.mtimeNs), file.size, hold.sourceIn,
      ...(hdr ? [hdr, toneMapRevision(hdr), sdrLook, ...(sdrLook === "iphone" ? ["srgb"] : [])] : [])])).digest("hex");
    const still = join(ctx.paths.tmp, "handoff", key + ".png");
    await mkdir(join(ctx.paths.tmp, "handoff"), { recursive: true });
    const size = await stat(still).then(s => s.size, async () => {
      const staged = still + "." + randomUUID() + ".part";
      try {
        // A PNG can't say it is HDR, so an HDR recording's picture becomes an ordinary one. A Log one stays as its recording is.
        const png = await extractFrame(file.source, hold.sourceIn, { native: true, format: "png", still: false, fps: asset.fps,
          hdr: asset.color?.hdr, sdrLook: asset.color?.sdrLook, signal });
        await writeFile(staged, png);
        await renameWithRetry(staged, still, signal);
        return png.length;
      } finally { await removeTemporary(staged); }
    });
    freezes.set(hold.id, { url: mediaUrl(name), fileName: name, hasVideo: true, hasAudio: false,
      width: source.width, height: source.height, duration: 0, still: true });
    files.push({ path: `Media/${name}`, source: still, size });
  }

  const fcpxml = fitExportName(base, ".fcpxml"), otio = fitExportName(base, ".otio"), premiere = fitExportName(base, " Premiere.xml");
  files.unshift(
    { path: fcpxml, text: toFcpxml(project, timeline, sources, { colorStills }) },
    { path: premiere, text: toPremiereXml(project, timeline, sources, colorStills, freezes) },
    { path: otio, text: JSON.stringify(toOtio(project, timeline, { sources }), null, 2) },
  );
  const captions = captionTracks(timeline);
  const captionFiles = handoffFileNames(captions.map(({ track }) =>
    captions.length > 1 ? `${base} captions (${safeFileName(track.name)}).srt` : `${base} captions.srt`));
  const styledFiles: string[] = [];
  for (const [i, { track, cues }] of captions.entries()) {
    files.push({ path: captionFiles[i]!, text: timelineToSrt(timeline, { trackId: track.id }) });
    const text = styledCaptionFile(project, timeline, track, cues);
    if (text) {
      const path = captionFiles[i]!.replace(/\.srt$/, ".ass");
      files.push({ path, text });
      styledFiles.push(path);
    }
  }
  const audio = includeProcessedAudio ? await handoffAudio(ctx, project, timeline, sources, signal) : undefined;
  if (audio) files.push(...audio.files);
  const mix = audio?.files[0];
  const processedPremiere = mix && fitExportName(base, " Premiere processed.xml");
  if (mix && processedPremiere) {
    files.push({ path: processedPremiere, text: toPremiereXml(project, timeline, sources, colorStills, freezes, {
      url: fileUrl(mix.path), fileName: basename(mix.path), hasVideo: false, hasAudio: true,
      audioRate: project.settings.sampleRate, audioChannels: project.settings.audioChannels, duration: timelineDuration(timeline),
    }) });
  }
  files.push({ path: "Read me.txt", text: handoffReadMe({
    processedPremiere,
    processedAudio: audio?.files.map(file => file.path),
    projectName: project.name, timelineFiles: { fcpxml, otio, premiere }, captionFiles, styledFiles,
    losses: handoffLosses(project, timeline, sources), warnings: handoffRateWarnings(project, timeline, sources),
  }) });
  const mediaBytes = files.reduce((sum, file) => sum + ("size" in file ? file.size : 0), 0);
  ctx.log(`[export] hand-off of ${logId(project.id)} ready in ${humanDuration(Date.now() - started)}: ${assets.length} footage ${assets.length === 1 ? "file" : "files"}`
    + ` (${(mediaBytes / 1e6).toFixed(1)} MB), ${colors.length} colour ${colors.length === 1 ? "still" : "stills"} (${stillsMade} made, ${colors.length - stillsMade} reused),`
    + ` ${captions.length} caption ${captions.length === 1 ? "file" : "files"}${unreadable ? `, ${unreadable} ffprobe couldn’t read` : ""}`);
  return { files, mediaBytes, ...(audio && { processedAudio: audio.files.length > 0, staging: audio.staging }) };
}
