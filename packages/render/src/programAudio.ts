/**
 * Delivery/program audio mixing: sample-exact lossless sections concatenated
 * into one continuous AAC program so encoder priming never lands on interior edits.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { mediaSourceWindow, planSegments, sha256, snapToFrame, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { MediaAsset, Project, Timeline, TimeRange } from "@scarlet/timeline";
import { audioEffectDelay, effectFilters, effectKind, hasRevisedSound } from "./effects.js";
import { BEST_AUDIO_BITRATE, COMPRESSED_AUDIO_BITRATE, PROGRAM_AUDIO_BITRATE } from "./encoder.js";
import { fnum, runFfmpeg, sampleCount } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { clipPlacement } from "./graphTransform.js";
import { isImagePath } from "./probe.js";
import type { RenderOptions } from "./render.js";
import { DELIVERY_AUDIO_REVISION } from "./segmentKey.js";
import { concatFile, exportSegments, fileHasContent, publishSegment, renderBatch, segmentTimelines, withStagedFile, withTempDir } from "./segmentUtils.js";

export interface ProgramAudioOptions extends RenderOptions {
  exportRange?: TimeRange;
  concurrency?: number;
}

/** The caches for the lossless sections and complete program are identified by their inputs. */
function audioMixPlan(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, output: "mix" | "program", media: Map<string, MediaAsset>, bitrate = PROGRAM_AUDIO_BITRATE) {
  const { sampleRate, audioChannels } = project.settings;
  const inputs = timeline.tracks.flatMap(track => track.clips.flatMap(clip => {
    if (clip.kind !== "media" || clip.freezeFrame) return [];
    const p = clipPlacement(clip, range, 0.5 / sampleRate);
    if (!p) return [];
    const asset = media.get(clip.mediaId);
    const win = mediaSourceWindow(clip, p.local0, p.vis);
    const mergedEffects = track.effects?.length ? [...clip.effects, ...track.effects] : clip.effects;
    return [{
      source: asset?.hash ?? asset?.path ?? clip.mediaId, kind: asset?.kind, hasAudio: asset?.hasAudio,
      ...((clip.audioTrack ?? asset?.audioTrack) !== undefined ? { audioTrack: clip.audioTrack ?? asset?.audioTrack } : {}),
      graphicStill: asset?.kind === "graphic" ? isImagePath(asset.path) : undefined,
      videoStart: asset?.previewClock?.videoStart, volume: clip.volume, speed: clip.speed,
      ...(clip.reverse ? { reverse: true } : {}),
      ...(clip.speedKeyframes?.length ? { speedKeyframes: clip.speedKeyframes, sourceDuration: fnum(win.duration) } : {}),
      seek: fnum(win.start), visible: fnum(p.vis), delay: Math.round(p.pos * sampleRate),
      effects: mergedEffects.filter(effect => effectKind(effect.type) !== "video"),
      fades: clip.audioFadeIn || clip.audioFadeOut ? [clip.audioFadeIn, clip.audioFadeOut, p.local0, p.clipDur] : undefined,
      // The level a keyframe gives is timed from the clip's start, so the section's place in the clip goes with it.
      levels: clip.volumeKeyframes?.length ? [clip.volumeKeyframes, fnum(p.local0)] : undefined,
      // A sound an effect plays late used to end that much early: mixes made then aren't reused. Nor are the ones
      // where it then ran that much past the end of a clip played backwards or at a ramped speed.
      lateTail: audioEffectDelay(mergedEffects) > 0 ? (clip.reverse || clip.speedKeyframes?.length ? 2 : true) : undefined,
      // Nor mixes made with a limiter or a pan as they were (`hasRevisedSound`).
      revisedSound: hasRevisedSound(mergedEffects) || undefined,
    }];
  }));
  const masterEffects = (timeline.audioEffects ?? []).filter(e => e.enabled !== false && effectKind(e.type) === "audio");
  const samples = sampleCount(range.start, range.end, sampleRate);
  const codec = output === "program" ? ["-c:a", "aac", "-b:a", bitrate] : ["-c:a", "alac"];
  const key = sha256(stableStringify([
    `delivery-mix-${DELIVERY_AUDIO_REVISION}`, sampleRate, audioChannels, samples, inputs, codec,
    ...(masterEffects.length ? [masterEffects] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
  ]));
  const file = path.join(cacheDir, output + "-" + key + ".m4a");
  return { timeline, range, samples, codec, file };
}

/** Render original samples. AAC encoder priming belongs to the complete program, never to an interior edit. */
async function mixAudio(project: Project, plan: ReturnType<typeof audioMixPlan>, opts: RenderOptions) {
  const { timeline, range, samples, codec, file } = plan;
  const { sampleRate, audioChannels } = project.settings;
  if (await fileHasContent(file)) return file;
  return withStagedFile(file, "part.m4a", async temp => {
    const graph = await buildFilterGraph(project, timeline, range, { ...opts, audioOnly: true, pictureOnly: false, audioSamples: samples });
    try {
      await runFfmpeg(["-y", ...graph.args, "-map_chapters", "-1", ...codec, "-ar", String(sampleRate), "-ac", String(audioChannels), "-movie_timescale", String(sampleRate), temp],
        { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
      await publishSegment(temp, file);
      return file;
    } finally {
      await graph.cleanup();
    }
  });
}

/** Each original sample is mixed once. One continuous AAC encode keeps priming out of the joins. */
export async function renderProgramAudio(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const audible: Timeline = { ...timeline, tracks: timeline.tracks
    .filter(track => track.kind !== "caption" && !track.muted)
    .map(track => ({ ...track, clips: track.clips.filter(clip => clip.kind === "media" &&
      clip.enabled !== false && !clip.freezeFrame && clip.volume > 0 && media.get(clip.mediaId)?.hasAudio !== false) })) };
  const duration = timelineDuration(timeline);
  const bitrate = opts.best ? BEST_AUDIO_BITRATE : opts.quality === "preview" ? COMPRESSED_AUDIO_BITRATE : PROGRAM_AUDIO_BITRATE;
  // A short cut list fits one FFmpeg graph. Bound the number of simultaneously open
  // decoders on busy cuts by mixing to sample-counted lossless segments instead.
  if (audible.tracks.reduce((n, track) => n + track.clips.length, 0) <= 16) {
    const range = opts.exportRange ?? { start: 0, end: snapToFrame(duration, project.settings.fps) };
    return mixAudio(project, audioMixPlan(project, audible, range, cacheDir, "program", media, bitrate), opts);
  }
  // Apply master bus effects once across the continuous concatenated soundtrack, never independently per 10 s segment.
  const rawAudible: Timeline = timeline.audioEffects?.length ? { ...audible, audioEffects: undefined } : audible;
  const masterEffects = (timeline.audioEffects ?? []).filter(e => e.enabled !== false && effectKind(e.type) === "audio");
  const ranges = exportSegments(planSegments(project, rawAudible, 10, duration), opts.exportRange);
  const parts = segmentTimelines(rawAudible, ranges);
  const mixes = ranges.map((range, i) => audioMixPlan(project, parts[i]!, range, cacheDir, "mix", media));
  const files = mixes.map(mix => mix.file);
  const { sampleRate, audioChannels } = project.settings;
  const key = sha256(stableStringify([
    "delivery-aac-1", sampleRate, audioChannels, bitrate, files.map(f => path.basename(f)),
    ...(masterEffects.length ? [masterEffects] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
  ]));
  const file = path.join(cacheDir, "program-" + key + ".m4a");
  if (await fileHasContent(file)) return file;
  await renderBatch(mixes.length, Math.max(1, opts.concurrency ?? 1), opts.signal, async (i, signal) => {
    await mixAudio(project, mixes[i]!, { ...opts, signal });
  });
  // Another export may have finished the program while its sections were being mixed.
  if (await fileHasContent(file)) return file;
  return withTempDir(opts.tempDir, "scarlet-sound-", temp => withStagedFile(file, "part.m4a", async staged => {
    const list = path.join(temp, "sound.txt");
    await fs.writeFile(list, files.map(concatFile).join("\n") + "\n");
    const masterFilters = masterEffects.length
      ? effectFilters(masterEffects, "audio", { mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots, warn: () => {} })
      : [];
    const masterLate = audioEffectDelay(masterEffects);
    const totalSamples = mixes.reduce((n, m) => n + m.samples, 0);
    const afChain = masterFilters.length
      ? [
          ...(masterLate > 0 ? [`apad=pad_dur=${fnum(masterLate)}`] : []),
          ...masterFilters,
          ...(masterLate > 0 ? [`atrim=start=${fnum(masterLate)}`, "asetpts=PTS-STARTPTS"] : []),
          `apad,atrim=end_sample=${totalSamples},asetpts=N/SR/TB`,
        ].join(",")
      : "asetpts=N/SR/TB";
    await runFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:a:0", "-map_chapters", "-1",
      "-af", afChain, "-c:a", "aac", "-b:a", bitrate, "-ar", String(sampleRate), "-ac", String(audioChannels), "-movie_timescale", String(sampleRate), staged],
      { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
    await publishSegment(staged, file);
    return file;
  }));
}
