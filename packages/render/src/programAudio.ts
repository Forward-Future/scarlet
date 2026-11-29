/**
 * Delivery/program audio mixing: sample-exact lossless sections concatenated
 * into one continuous AAC program so encoder priming never lands on interior edits.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { planSegments, sha256, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Effect, MediaAsset, Project, Timeline, TimeRange } from "@scarlet/timeline";
import { audioEffectDelay, effectFilters, hasRevisedSound } from "./effects.js";
import { BEST_AUDIO_BITRATE, COMPRESSED_AUDIO_BITRATE, PROGRAM_AUDIO_BITRATE } from "./encoder.js";
import { fnum, runFfmpeg, sampleCount } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { audibleTimeline, masterSoundEffects, mixesSectionSound, sectionMixSpan, soundInputs, wholeVideo } from "./masterSound.js";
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

/** Each original sample is mixed once. One continuous AAC encode keeps priming out of the joins. */
export async function renderProgramAudio(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  // The whole video's loudness, in a part of it too, so the part sounds as the player plays it.
  timeline = await resolveLoudness(project, timeline, cacheDir, opts);
  const audible = audibleTimeline(timeline, media);
  const bitrate = opts.best ? BEST_AUDIO_BITRATE : opts.quality === "preview" ? COMPRESSED_AUDIO_BITRATE : PROGRAM_AUDIO_BITRATE;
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
 * A playback section's sound as the whole video has it there, when the whole mix has sound effects: mixed from as far
 * before the section as they still hear and on as far as they look ahead (`sectionMixSpan`), through them, with what
 * is outside the section dropped, and loudness at the gain measured for the whole video. Lossless, the section's
 * samples exactly. Undefined when the section's own mix is the video's sound there (`mixesSectionSound`).
 */
export async function renderSectionSound(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, opts: RenderOptions): Promise<string | undefined> {
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  if (!mixesSectionSound(masterSoundEffects(timeline), start, end, sampleRate)) return undefined;
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const resolved = await resolveLoudness(project, timeline, cacheDir, opts);
  const { from, to } = sectionMixSpan(start, end, masterSoundEffects(resolved), sampleRate);
  const plan = audioMixPlan(project, audibleTimeline(resolved, media), { start: from / sampleRate, end: to / sampleRate }, cacheDir, "section", media,
    undefined, { skip: start - from, samples: end - start });
  return mixAudio(project, plan, opts);
}

const isLoudness = (effect: Effect) => effect.enabled !== false && effect.type === "loudnorm";

/**
 * The timeline with each loudness on the whole mix given the integrated loudness of the sound that reaches it, measured
 * over the whole video (`measured`): it then plays as one gain wherever the video is rendered from. Measured once for
 * each version of the video's sound and kept in `cacheDir`.
 */
export async function resolveLoudness(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions): Promise<Timeline> {
  if (!timeline.audioEffects?.some(isLoudness)) return timeline;
  const resolved: Effect[] = [];
  for (const effect of timeline.audioEffects) {
    resolved.push(isLoudness(effect)
      ? { ...effect, params: { ...effect.params, measured: await measureLoudness(project, { ...timeline, audioEffects: [...resolved] }, cacheDir, opts) } }
      : effect);
  }
  return { ...timeline, audioEffects: resolved };
}

interface SharedMeasure {
  controller: AbortController;
  waiting: number;
  result: Promise<number>;
}

const measuring = new Map<string, SharedMeasure>();

/**
 * The integrated loudness (LUFS, BS.1770) of the whole video's sound through its effects on the whole mix. Sections
 * of playback asked for together wait on one measurement; it stops once none of them wants it.
 */
async function measureLoudness(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions): Promise<number> {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const audible = audibleTimeline(timeline, media);
  const range = wholeVideo(project, timeline);
  const duration = timelineDuration(timeline);
  const { sampleRate, audioChannels } = project.settings;
  const effects = masterSoundEffects(timeline);
  const key = sha256(stableStringify(["loudness-1", sampleRate, audioChannels, sampleCount(range.start, range.end, sampleRate),
    soundInputs(project, audible, range, media), effects]));
  const file = path.join(cacheDir, `loudness-${key}.json`);
  const kept = await fs.readFile(file, "utf8").then(text => (JSON.parse(text) as { lufs?: unknown }).lufs, () => undefined);
  if (typeof kept === "number") return kept;
  const signal = opts.signal;
  signal?.throwIfAborted();
  let job = measuring.get(file);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const created: SharedMeasure = { controller, waiting: 0, result: Promise.resolve(0) };
    created.result = measure(project, audible, range, duration, effects, cacheDir, media, { ...opts, signal: controller.signal }).then(async lufs => {
      await withStagedFile(file, "part.json", async staged => {
        await fs.writeFile(staged, JSON.stringify({ lufs }));
        await publishSegment(staged, file);
      });
      return lufs;
    }).finally(() => { if (measuring.get(file) === created) measuring.delete(file); });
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
