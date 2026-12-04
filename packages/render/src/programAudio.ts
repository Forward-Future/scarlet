/**
 * Delivery/program audio mixing: sample-exact lossless sections concatenated
 * into one continuous AAC program so encoder priming never lands on interior edits.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { planSegments, sha256, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, Project, Timeline, TimeRange, Track } from "@scarlet/timeline";
import { audioEffectDelay, effectFilters, hasRevisedSound } from "./effects.js";
import { BEST_AUDIO_BITRATE, COMPRESSED_AUDIO_BITRATE, PROGRAM_AUDIO_BITRATE } from "./encoder.js";
import { fnum, logRender, runFfmpeg, sampleCount } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { clipPlacement } from "./graphTransform.js";
import {
  audibleTimeline,
  clipLoudnessScope,
  isAudibleClip,
  isLoudnessEffect,
  masterSoundEffects,
  mixesSectionSound,
  rangeUsesScopedLoudness,
  sectionMixSpan,
  soundInputs,
  trackLoudnessScope,
  wholeVideo,
} from "./masterSound.js";
import type { RenderOptions } from "./render.js";
import { DELIVERY_AUDIO_REVISION } from "./segmentKey.js";
import { concatFile, exportSegments, fileHasContent, publishSegment, renderBatch, segmentTimelines, withStagedFile, withTempDir } from "./segmentUtils.js";

export interface ProgramAudioOptions extends RenderOptions {
  exportRange?: TimeRange;
  concurrency?: number;
}

/**
 * The caches for the lossless sections and complete program are identified by their inputs. `trim` keeps `samples`
 * after `skip` of them, after the effects on the whole mix: the sound around a part they hear (`sectionMixSpan`).
 */
function audioMixPlan(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, output: "mix" | "program" | "section",
  media: Map<string, MediaAsset>, bitrate = PROGRAM_AUDIO_BITRATE, trim?: { skip: number; samples: number }) {
  const { sampleRate, audioChannels } = project.settings;
  const inputs = soundInputs(project, timeline, range, media);
  const masterEffects = masterSoundEffects(timeline);
  const samples = sampleCount(range.start, range.end, sampleRate);
  const codec = output === "program" ? ["-c:a", "aac", "-b:a", bitrate] : ["-c:a", "alac"];
  const key = sha256(stableStringify([
    `delivery-mix-${DELIVERY_AUDIO_REVISION}`, sampleRate, audioChannels, samples, inputs, codec,
    ...(masterEffects.length ? [masterEffects] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
    ...(trim ? [{ trim }] : []),
  ]));
  const file = path.join(cacheDir, output + "-" + key + ".m4a");
  return { timeline, range, samples, codec, file, trim };
}

/** Render original samples. AAC encoder priming belongs to the complete program, never to an interior edit. */
async function mixAudio(project: Project, plan: ReturnType<typeof audioMixPlan>, opts: RenderOptions) {
  const { timeline, range, samples, codec, file, trim } = plan;
  const { sampleRate, audioChannels } = project.settings;
  if (await fileHasContent(file)) return file;
  return withStagedFile(file, "part.m4a", async temp => {
    const graph = await buildFilterGraph(project, timeline, range, { ...opts, audioOnly: true, pictureOnly: false, audioSamples: samples,
      audioFilter: trim ? `atrim=start_sample=${trim.skip}:end_sample=${trim.skip + trim.samples},asetpts=N/SR/TB` : undefined });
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

/** A short cut list fits one FFmpeg graph; a busier one is mixed in sections (`sectionMixes`) so fewer decoders are open at once. */
const countClips = (timeline: Timeline) => timeline.tracks.reduce((n, track) => n + track.clips.length, 0);

/**
 * A long video's sound in 10 s lossless sections, without the effects on the whole mix, from `mixed` (default the
 * whole video). `duration` is the whole timeline's, captions and pictures too.
 */
function sectionMixes(project: Project, audible: Timeline, duration: number, cacheDir: string, media: Map<string, MediaAsset>, mixed?: TimeRange) {
  const raw: Timeline = audible.audioEffects?.length ? { ...audible, audioEffects: undefined } : audible;
  const ranges = exportSegments(planSegments(project, raw, 10, duration), mixed);
  const parts = segmentTimelines(raw, ranges);
  return ranges.map((range, i) => audioMixPlan(project, parts[i]!, range, cacheDir, "mix", media));
}

async function mixSections(project: Project, mixes: ReturnType<typeof sectionMixes>, opts: ProgramAudioOptions) {
  await renderBatch(mixes.length, Math.max(1, opts.concurrency ?? 1), opts.signal, async (i, signal) => {
    await mixAudio(project, mixes[i]!, { ...opts, signal });
  });
}

/** The effects on the whole mix as filters over the joined sections, back at the project's rate. None when they do nothing. */
function masterChain(effects: Effect[], project: Project, opts: RenderOptions): string[] {
  const { sampleRate } = project.settings;
  const filters = effects.length ? effectFilters(effects, "audio", { mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots, sampleRate, warn: () => {} }) : [];
  if (!filters.length) return [];
  const late = audioEffectDelay(effects);
  return [
    ...(late > 0 ? [`apad=pad_dur=${fnum(late)}`] : []),
    ...filters,
    ...(late > 0 ? [`atrim=start=${fnum(late)}`, "asetpts=PTS-STARTPTS"] : []),
    // The joined length below is counted in samples at the project's rate.
    `aformat=sample_rates=${sampleRate}`,
  ];
}

/** Keep temporary sound copies out of picture rendering, loudness measurement and exports.
 * Resolve just the recordings in this window and retry the originals if a copy disappears. */
async function withPreviewSound(project: Project, timeline: Timeline, range: TimeRange, opts: RenderOptions,
  mix: (inputs: Project) => Promise<string>): Promise<string> {
  const resolve = opts.previewSound;
  if (!opts.temporaryLevels || !resolve) return mix(project);
  const used = new Set(segmentTimelines(timeline, [range])[0]!.tracks.flatMap(track =>
    track.clips.flatMap(clip => clip.kind === "media" && clip.volume > 0 ? [clip.mediaId] : [])));
  try {
    const media = await Promise.all(project.media.map(async asset =>
      used.has(asset.id) ? await resolve(asset, opts.signal) ?? asset : asset));
    if (media.some((asset, i) => asset !== project.media[i])) return await mix({ ...project, media });
  } catch (error) {
    opts.signal?.throwIfAborted();
    logRender(() => `[render] Retrying preview sound from originals: ${String(error).split("\n")[0]}`);
  }
  return mix(project);
}

/** Each original sample is mixed once. One continuous AAC encode keeps priming out of the joins. */
export async function renderProgramAudio(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  // The whole video's loudness, in a part of it too, so the part sounds as the player plays it.
  timeline = await resolveLoudness(project, timeline, cacheDir, opts);
  return withPreviewSound(project, timeline, opts.exportRange ?? wholeVideo(project, timeline), opts,
    inputs => mixProgram(inputs, timeline, cacheDir, opts));
}

async function mixProgram(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const audible = audibleTimeline(timeline, media);
  const bitrate = opts.best ? BEST_AUDIO_BITRATE : opts.quality === "preview" && opts.exportHeight !== undefined ? COMPRESSED_AUDIO_BITRATE : PROGRAM_AUDIO_BITRATE;
  const { sampleRate, audioChannels } = project.settings;
  const masterEffects = masterSoundEffects(timeline);
  // A part of the video is mixed from a little before it, so the effects on the whole mix start it as the whole video has them.
  const range = opts.exportRange ?? wholeVideo(project, timeline);
  const start = Math.round(range.start * sampleRate);
  const skip = start - sectionMixSpan(start, start, masterEffects, sampleRate).from;
  const mixed = skip > 0 ? { start: (start - skip) / sampleRate, end: range.end } : opts.exportRange;
  // A short cut list fits one FFmpeg graph. Bound the number of simultaneously open
  // decoders on busy cuts by mixing to sample-counted lossless segments instead.
  if (countClips(audible) <= 16) {
    const trim = skip > 0 ? { skip, samples: sampleCount(range.start, range.end, sampleRate) } : undefined;
    return mixAudio(project, audioMixPlan(project, audible, mixed ?? range, cacheDir, "program", media, bitrate, trim), opts);
  }
  // Apply master bus effects once across the continuous concatenated soundtrack, never independently per 10 s segment.
  const mixes = sectionMixes(project, audible, timelineDuration(timeline), cacheDir, media, mixed);
  const files = mixes.map(mix => mix.file);
  const key = sha256(stableStringify([
    "delivery-aac-1", sampleRate, audioChannels, bitrate, files.map(f => path.basename(f)),
    ...(masterEffects.length ? [masterEffects] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
    ...(skip > 0 ? [{ skip }] : []),
  ]));
  const file = path.join(cacheDir, "program-" + key + ".m4a");
  if (await fileHasContent(file)) return file;
  await mixSections(project, mixes, opts);
  // Another export may have finished the program while its sections were being mixed.
  if (await fileHasContent(file)) return file;
  return withTempDir(opts.tempDir, "scarlet-sound-", temp => withStagedFile(file, "part.m4a", async staged => {
    const list = path.join(temp, "sound.txt");
    await fs.writeFile(list, files.map(concatFile).join("\n") + "\n");
    const chain = masterChain(masterEffects, project, opts);
    const totalSamples = mixes.reduce((n, m) => n + m.samples, 0);
    const afChain = chain.length || skip > 0
      ? [
          ...chain,
          ...(skip > 0 ? [`atrim=start_sample=${skip}`, "asetpts=N/SR/TB"] : []),
          `apad,atrim=end_sample=${totalSamples - skip},asetpts=N/SR/TB`,
        ].join(",")
      : "asetpts=N/SR/TB";
    await runFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:a:0", "-map_chapters", "-1",
      "-af", afChain, "-c:a", "aac", "-b:a", bitrate, "-ar", String(sampleRate), "-ac", String(audioChannels), "-movie_timescale", String(sampleRate), staged],
      { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
    await publishSegment(staged, file);
    return file;
  }));
}

/**
 * A playback section's sound as the whole video has it there, when the whole mix has sound effects or a track/clip
 * heard in the section has loudness: mixed from as far before the section as master effects still hear and on as far
 * as they look ahead (`sectionMixSpan`), through them, with what is outside the section dropped, and loudness at the
 * constant gain measured for the full video, track, or clip. Lossless, the section's samples exactly. Undefined when
 * the section's own mix is the video's sound there.
 */
export async function renderSectionSound(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, opts: RenderOptions): Promise<string | undefined> {
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  const masterEffects = masterSoundEffects(timeline);
  const masterMixes = masterEffects.length > 0 && mixesSectionSound(masterEffects, start, end, sampleRate);
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const { from, to } = masterMixes ? sectionMixSpan(start, end, masterEffects, sampleRate) : { from: start, to: end };
  const spanRange = { start: from / sampleRate, end: to / sampleRate };
  const audible = audibleTimeline(timeline, media);
  const scoped = rangeUsesScopedLoudness(project, audible, spanRange, masterEffects);
  if (!masterMixes && !scoped) return undefined;
  const resolved = await resolveLoudness(project, timeline, cacheDir, opts, masterEffects.some(isLoudnessEffect) ? undefined : spanRange);
  return withPreviewSound(project, audible, spanRange, opts, inputs => {
    const sources = new Map(inputs.media.map(asset => [asset.id, asset]));
    const plan = audioMixPlan(inputs, audibleTimeline(resolved, sources), spanRange, cacheDir, "section", sources,
      undefined, { skip: start - from, samples: end - start });
    return mixAudio(inputs, plan, opts);
  });
}

const isUnmeasuredLoudness = (effect: Effect) =>
  isLoudnessEffect(effect) && !(typeof effect.params?.measured === "number" && Number.isFinite(effect.params.measured));

/**
 * The timeline with each `loudnorm` (on a clip, on a track, or on the whole mix) given the integrated loudness of the
 * sound that reaches it (`measured`): across the full clip for clip loudness, across all audible clips on the track
 * for track loudness, and across the whole video for master loudness. It then plays as one constant gain wherever the
 * video is rendered from, avoiding single-pass `loudnorm` pumping short cut-boundary slices. Measured once per sound
 * version and cached in `cacheDir`.
 */
export function resolveLoudness(
  project: Project,
  timeline: Timeline,
  cacheDir: string,
  opts: RenderOptions,
  activeRange?: TimeRange,
): Promise<Timeline> {
  // Every fragment uses the same opening sample. Measuring the fragment itself would turn
  // quiet cuts up and loud cuts down. Don't start a separate measurement for every clip.
  return applyLevels(project, timeline, activeRange, opts.temporaryLevels
    ? (scope, range) => range ? Promise.resolve(-70) : previewLevel(project, scope, cacheDir, opts)
    : (scope, range) => measureLoudness(project, scope, cacheDir, opts, range));
}

/** Estimate master gain from up to ten seconds starting at the first audible clip. Keep the
 * sample small enough for a single graph, even in a densely cut opening. The silence value
 * leaves gain alone but keeps the peak limiter when there is no usable sample. */
async function previewLevel(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions) {
  const audible = audibleTimeline(timeline, new Map(project.media.map(asset => [asset.id, asset])));
  let start = Infinity;
  for (const track of audible.tracks) for (const clip of track.clips) start = Math.min(start, clip.timelineIn);
  const end = Math.min(start + 10, wholeVideo(project, timeline).end);
  for (let length = end - start; length >= 0.4; length /= 2) {
    const range = { start, end: start + length };
    const sample = segmentTimelines(audible, [range])[0]!;
    if (countClips(sample) > 16) continue;
    try {
      return await measureLoudness(project, sample, cacheDir, opts, range);
    } catch (error) {
      opts.signal?.throwIfAborted();
      // An unavailable opening recording shouldn't stop playback elsewhere in the edit.
      logRender(() => `[render] Could not estimate preview volume: ${String(error).split("\n")[0]}`);
      break;
    }
  }
  return -70;
}

const missingLevel = Symbol("loudness not measured yet");

/** Follow the same dependencies as an export, stopping at the first missing measurement without starting an encoder. */
export async function loudnessReady(project: Project, timeline: Timeline, cacheDir: string): Promise<boolean> {
  try {
    await applyLevels(project, timeline, undefined, async (scope, range) => {
      const { file } = measurement(project, scope, cacheDir, range);
      const value = await savedLevel(file);
      if (value === undefined) throw missingLevel;
      return value;
    });
    return true;
  } catch (error) {
    if (error === missingLevel) return false;
    throw error;
  }
}

async function applyLevels(project: Project, timeline: Timeline, activeRange: TimeRange | undefined,
  read: (scope: Timeline, range?: TimeRange) => Promise<number>): Promise<Timeline> {
  const needsMaster = timeline.audioEffects?.some(isUnmeasuredLoudness) ?? false;
  const needsScoped = timeline.tracks.some(track =>
    track.kind !== "caption" && !track.muted && (
      (track.effects?.some(isUnmeasuredLoudness) ?? false) ||
      track.clips.some(clip => clip.kind === "media" && clip.enabled !== false && !clip.freezeFrame && clip.volume > 0 && clip.effects.some(isUnmeasuredLoudness))
    ));
  if (!needsMaster && !needsScoped) return timeline;

  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const eps = 0.5 / project.settings.sampleRate;
  const clipFilter = activeRange && !needsMaster
    ? (clip: Clip) => clipPlacement(clip, activeRange, eps) !== undefined
    : () => true;

  let changed = false;
  const resolvedTracks: Track[] = [];
  for (const track of timeline.tracks) {
    if (track.kind === "caption" || track.muted) {
      resolvedTracks.push(track);
      continue;
    }
    const audibleClips = track.clips.filter((clip): clip is MediaClip => isAudibleClip(clip, media));
    if (!audibleClips.length) {
      resolvedTracks.push(track);
      continue;
    }
    const trackRelevant = audibleClips.some(clipFilter);
    const resolveTrackLoudness = trackRelevant && (track.effects?.some(isUnmeasuredLoudness) ?? false);
    // Track loudness measures all audible clips on the track, so any clip loudness on that track must resolve first.
    const resolveClipIf = resolveTrackLoudness ? () => true : clipFilter;

    let clipsChanged = false;
    const resolvedClips: Clip[] = [];
    for (const clip of track.clips) {
      if (!isAudibleClip(clip, media) || !resolveClipIf(clip) || !clip.effects.some(isUnmeasuredLoudness)) {
        resolvedClips.push(clip);
        continue;
      }
      const nextEffects: Effect[] = [];
      for (const effect of clip.effects) {
        if (!isUnmeasuredLoudness(effect)) {
          nextEffects.push(effect);
          continue;
        }
        const scope = clipLoudnessScope(timeline, track, clip, [...nextEffects]);
        const measured = scope ? await read(scope.timeline, scope.range) : -70;
        nextEffects.push({ ...effect, params: { ...effect.params, measured } });
      }
      clipsChanged = true;
      resolvedClips.push({ ...clip, effects: nextEffects });
    }

    let nextTrack = clipsChanged ? { ...track, clips: resolvedClips } : track;
    if (resolveTrackLoudness && nextTrack.effects) {
      const trackAudibleClips = nextTrack.clips.filter((clip): clip is MediaClip => isAudibleClip(clip, media));
      const nextTrackEffects: Effect[] = [];
      for (const effect of nextTrack.effects) {
        if (!isUnmeasuredLoudness(effect)) {
          nextTrackEffects.push(effect);
          continue;
        }
        const scope = trackLoudnessScope(project, timeline, nextTrack, trackAudibleClips, [...nextTrackEffects]);
        const measured = scope ? await read(scope.timeline, scope.range) : -70;
        nextTrackEffects.push({ ...effect, params: { ...effect.params, measured } });
      }
      nextTrack = { ...nextTrack, effects: nextTrackEffects };
      changed = true;
    } else if (clipsChanged) {
      changed = true;
    }
    resolvedTracks.push(nextTrack);
  }

  let nextTimeline = changed ? { ...timeline, tracks: resolvedTracks } : timeline;
  if (needsMaster && nextTimeline.audioEffects) {
    const resolvedMaster: Effect[] = [];
    for (const effect of nextTimeline.audioEffects) {
      resolvedMaster.push(isUnmeasuredLoudness(effect)
        ? { ...effect, params: { ...effect.params, measured: await read({ ...nextTimeline, audioEffects: [...resolvedMaster] }) } }
        : effect);
    }
    nextTimeline = { ...nextTimeline, audioEffects: resolvedMaster };
  }
  return nextTimeline;
}

interface SharedMeasure {
  controller: AbortController;
  waiting: number;
  result: Promise<number>;
}

const measuring = new Map<string, SharedMeasure>();

function measurement(project: Project, timeline: Timeline, cacheDir: string, range = wholeVideo(project, timeline)) {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const audible = audibleTimeline(timeline, media);
  const duration = Math.max(timelineDuration(timeline), range.end);
  const { sampleRate, audioChannels } = project.settings;
  const effects = masterSoundEffects(timeline);
  const key = sha256(stableStringify(["loudness-1", sampleRate, audioChannels, sampleCount(range.start, range.end, sampleRate),
    soundInputs(project, audible, range, media), effects]));
  const file = path.join(cacheDir, `loudness-${key}.json`);
  return { file, audible, range, duration, effects, media };
}

async function savedLevel(file: string): Promise<number | undefined> {
  const kept = await fs.readFile(file, "utf8").then(text => (JSON.parse(text) as { lufs?: unknown }).lufs).catch(() => undefined);
  return typeof kept === "number" && Number.isFinite(kept) ? kept : undefined;
}

/** One measurement per mix, shared by background work and exports until the last caller leaves. */
async function measureLoudness(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions, span?: TimeRange): Promise<number> {
  const { file, audible, range, duration, effects, media } = measurement(project, timeline, cacheDir, span);
  const kept = await savedLevel(file);
  if (kept !== undefined) return kept;
  const signal = opts.signal;
  signal?.throwIfAborted();
  let job = measuring.get(file);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const created: SharedMeasure = { controller, waiting: 0, result: Promise.resolve(0) };
    created.result = fs.mkdir(cacheDir, { recursive: true })
      .then(() => measure(project, audible, range, duration, effects, cacheDir, media, { ...opts, signal: controller.signal }))
      .then(async lufs => {
        await withStagedFile(file, "part.json", async staged => {
          await fs.writeFile(staged, JSON.stringify({ lufs }));
          await publishSegment(staged, file);
        });
        return lufs;
      })
      .finally(() => { if (measuring.get(file) === created) measuring.delete(file); });
    measuring.set(file, job = created);
  }
  job.waiting++;
  let abort: (() => void) | undefined;
  try {
    if (!signal) return await job.result;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([job.result, cancelled]);
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    if (--job.waiting === 0 && signal?.aborted) job.controller.abort();
  }
}

async function measure(project: Project, audible: Timeline, range: TimeRange, duration: number, effects: Effect[], cacheDir: string,
  media: Map<string, MediaAsset>, opts: RenderOptions): Promise<number> {
  const samples = sampleCount(range.start, range.end, project.settings.sampleRate);
  if (samples <= 0) return -70;
  // FFmpeg says the loudness it measured at the info level, when the sound ends.
  const loud = ["-loglevel", "info", "-nostats"];
  const ebur128 = "ebur128=framelog=quiet";
  let stderr: string;
  if (countClips(audible) <= 16) {
    const graph = await buildFilterGraph(project, audible, range, { ...opts, audioOnly: true, pictureOnly: false, audioSamples: samples, audioFilter: ebur128 });
    try {
      ({ stderr } = await runFfmpeg([...loud, ...graph.args, "-f", "null", "-"], { ffmpegPath: opts.ffmpegPath, signal: opts.signal }));
    } finally {
      await graph.cleanup();
    }
  } else {
    // The sections the export joins, mixed once for both.
    const mixes = sectionMixes(project, audible, duration, cacheDir, media);
    if (!mixes.length) return -70;
    await mixSections(project, mixes, opts);
    stderr = await withTempDir(opts.tempDir, "scarlet-loudness-", async temp => {
      const list = path.join(temp, "sound.txt");
      await fs.writeFile(list, mixes.map(mix => concatFile(mix.file)).join("\n") + "\n");
      const chain = [...masterChain(effects, project, opts), `apad,atrim=end_sample=${samples},asetpts=N/SR/TB`, ebur128];
      return (await runFfmpeg([...loud, "-f", "concat", "-safe", "0", "-i", list, "-map", "0:a:0", "-af", chain.join(","), "-f", "null", "-"],
        { ffmpegPath: opts.ffmpegPath, signal: opts.signal })).stderr;
    });
  }
  const said = /I:\s+(-?\d+(?:\.\d+)?|-inf)\s+LUFS/.exec(stderr.slice(stderr.lastIndexOf("Summary:")));
  if (!stderr.includes("Summary:") || !said) throw new Error("Could not measure the video's loudness.");
  return said[1] === "-inf" ? -70 : Number(said[1]);
}
