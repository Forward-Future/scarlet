/**
 * Delivery/program audio mixing: sample-exact lossless sections concatenated
 * into one continuous AAC program so encoder priming never lands on interior edits.
 */
import { hash } from "node:crypto";
import fs from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { clipEnd, firstIndex, planSegments, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, Project, Timeline, TimeRange, Track } from "@scarlet/timeline";
import { openedOnGap } from "./audioSeek.js";
import { audioEffectDelay, effectFilters, hasRevisedSound } from "./effects.js";
import { BEST_AUDIO_BITRATE, COMPRESSED_AUDIO_BITRATE, PROGRAM_AUDIO_BITRATE } from "./encoder.js";
import { fnum, logElapsed, logReason, logRender, machineBusy, resolveFfmpeg, resolveFfprobe, runCapture, runFfmpeg, sampleCount, withStreamInfoFallback } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { clipPlacement } from "./graphTransform.js";
import {
  audibleTimeline,
  clipLoudnessScope,
  delayedMixClock,
  isAudibleClip,
  isLoudnessEffect,
  masterSoundEffects,
  sectionClock,
  sectionMixSpan,
  soundInputs,
  trackLoudnessScope,
  wholeVideo,
  type SectionClock,
} from "./masterSound.js";
import type { RenderOptions } from "./render.js";
import { soundLasts } from "./joinMovies.js";
import { encodeInParts, encodeInTwo, MIN_PARTS_SECONDS, type SoundPart } from "./soundParts.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";
import { DELIVERY_AUDIO_REVISION } from "./segmentKey.js";
import { isStretched } from "./stretchedSound.js";
import { concatFile, exportSegments, fileHasContent, publishRenderFile, renderBatch, segmentTimelines, withStagedFile, withTempDir } from "./segmentUtils.js";

export interface ProgramAudioOptions extends RenderOptions {
  exportRange?: TimeRange;
  /** The most sections to mix at once. Default: what other mixes leave of `SECTION_MIXERS`. */
  concurrency?: number;
  onMixWarning?: (warning: string) => void;
  /** Put a lossless WAV in this handoff's staging directory. Only intermediate mixes use the shared cache. */
  wavDirectory?: string;
}

// AAC consumes exact sample positions. N/SR/TB can round just below an integer
// at a lossless section boundary, moving several packet timestamps one sample early.
const sampleClock = "asettb=1/sr,asetpts=N";
/** What the AAC encoder takes. A speed change works in the numbers the filters after it ask for, so a mix kept for the
 * encoder has to ask for the same ones to be the mix it would have heard. */
const encoderFormat = "aformat=sample_fmts=fltp";

/** The lossless sections that effects on the whole mix still have to play are kept this many times quieter (24 dB), and
 * raised again as they are joined. Whole-number samples would cut a peak over full scale flat before a limiter sees it. */
const HEADROOM = 16;

/**
 * The caches for the lossless sections and complete program are identified by their inputs. `trim` keeps `samples`
 * after `skip` of them, after the effects on the whole mix: the sound around a part they hear (`sectionMixSpan`).
 */
function audioMixPlan(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, output: "mix" | "program" | "section",
  media: Map<string, MediaAsset>, bitrate = PROGRAM_AUDIO_BITRATE, trim?: { skip: number; samples: number }, section?: SectionClock, headroom = false) {
  const { sampleRate, audioChannels } = project.settings;
  const joined = output === "program" ? undefined
    : trim ? { start: range.start + trim.skip / sampleRate, end: range.start + (trim.skip + trim.samples) / sampleRate } : range;
  const inputs = soundInputs(project, timeline, range, media, undefined, { clock: section }, joined);
  const masterEffects = masterSoundEffects(timeline);
  const clock = masterEffects.length && delayedMixClock(timeline, range, media, section);
  const samples = section ? section.before + section.samples + section.after : sampleCount(range.start, range.end, sampleRate);
  // The concat decoder uses the first ALAC section's bit depth for every packet.
  // A single camera can negotiate 16 bits and a mix 24, silently losing later audio.
  const codec = output === "program" ? ["-c:a", "aac", "-b:a", bitrate]
    : output === "mix" ? ["-c:a", "alac", "-sample_fmt", "s32p"] : ["-c:a", "alac"];
  const key = hash("sha256", stableStringify([
    `delivery-mix-${DELIVERY_AUDIO_REVISION}`, sampleRate, audioChannels, samples, inputs, codec,
    ...(masterEffects.length ? [masterEffects] : []),
    ...(clock ? [clock] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
    ...(trim ? [{ trim }] : []),
    ...(headroom ? [{ headroom: HEADROOM }] : []),
  ]));
  const file = path.join(cacheDir, output + "-" + key + ".m4a");
  return { timeline, range, samples, codec, bitrate, file, trim, output, section, joined, headroom };
}

/** The same mix before lossy encoding, with RF64 available for programs over 4 GiB. */
function soundOutput(project: Project, staged: string, codec: string[]) {
  const { sampleRate, audioChannels } = project.settings;
  const wav = staged.endsWith(".wav");
  return [
    ...(wav ? ["-c:a", "pcm_s24le", "-rf64", "auto"] : codec),
    "-ar", String(sampleRate), "-ac", String(audioChannels),
    ...(wav ? [] : ["-movie_timescale", String(sampleRate)]), staged,
  ];
}

/** Seconds of sound whose file is small enough to be read whole on the engine's thread, for its length. */
const SHORT_SOUND = 120;

async function checkProgramLength(staged: string, sampleRate: number, samples: number, opts: RenderOptions) {
  // A successful exit alone does not guarantee a complete soundtrack. Check the
  // exact length before handing it to another editor or reusing it. WAV has no start timestamp.
  if (!staged.endsWith(".wav") && samples <= SHORT_SOUND * sampleRate && await soundLasts(staged, sampleRate, samples).catch(() => false)) return;
  const { stdout } = await runCapture(resolveFfprobe(opts.ffprobePath), [
    "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_pts,time_base,duration_ts", "-of", "json", staged,
  ], { signal: opts.signal });
  const audio = JSON.parse(stdout.toString()).streams?.[0];
  if (audio?.time_base !== `1/${sampleRate}` || (!staged.endsWith(".wav") && audio.start_pts !== 0) || audio.duration_ts !== samples) {
    throw new Error("The finished soundtrack does not match the edit’s length. Scarlet stopped before saving it.");
  }
}

const mixing = new Map<string, SharedAudio<string[]>>();

/** Share the writer and its warnings. Readers can stop independently, even during the final audio encode. */
async function cachedMix(file: string, opts: ProgramAudioOptions, write: (signal: AbortSignal) => Promise<string[]>) {
  const warnings = await shareAudio(mixing, file, opts.signal, async signal => await fileHasContent(file) ? [] : write(signal));
  for (const warning of warnings) opts.onMixWarning?.(warning);
  return file;
}

async function mixAudio(project: Project, plan: ReturnType<typeof audioMixPlan>, opts: ProgramAudioOptions) {
  return cachedMix(plan.file, opts, signal => writeMix(project, plan, { ...opts, signal }));
}

/** Render original samples. AAC encoder priming belongs to the complete program, never to an interior edit. */
async function writeMix(project: Project, plan: ReturnType<typeof audioMixPlan>, opts: ProgramAudioOptions) {
  const { timeline, range, samples, codec, file, trim, section } = plan;
  const { sampleRate } = project.settings;
  return withStagedFile(file, "part" + path.extname(file), async temp => {
    const clock = plan.output === "program" ? sampleClock : "asetpts=N/SR/TB";
    const encoded = plan.output === "program" && !temp.endsWith(".wav") ? `,${encoderFormat}` : "";
    const audioFilter = trim ? `atrim=start_sample=${trim.skip}:end_sample=${trim.skip + trim.samples},${clock}${encoded}`
      : plan.output === "program" ? sampleClock + encoded : plan.headroom ? `volume=${1 / HEADROOM}` : undefined;
    const graph = await buildFilterGraph(project, timeline, range, { ...opts, indexedInputs: opts.indexedInputs ?? true,
      audioOnly: true, pictureOnly: false, audioSamples: samples, audioJoined: plan.joined, audioFilter, sectionClock: section });
    try {
      if (plan.output === "program" && await encodeSideBySide({ play: graph.args }, trim?.samples ?? samples, project, plan.bitrate, opts.tempDir, temp, opts)) {
        await publishRenderFile(temp, file, "cache", opts.signal);
        return graph.warnings;
      }
      const args = ["-y", ...graph.args, "-map_chapters", "-1", ...soundOutput(project, temp, codec)];
      await withStreamInfoFallback(args, opts.signal, actual => runFfmpeg(actual, { ffmpegPath: opts.ffmpegPath, signal: opts.signal }));
      if (plan.output === "program") await checkProgramLength(temp, sampleRate, trim?.samples ?? samples, opts);
      await publishRenderFile(temp, file, "cache", opts.signal);
      return graph.warnings;
    } finally {
      await graph.cleanup();
    }
  });
}

/** A short cut list fits one FFmpeg graph; a busier one is mixed in sections (`sectionMixes`) so fewer decoders are open at once. */
const countClips = (timeline: Timeline) => timeline.tracks.reduce((n, track) => n + track.clips.length, 0);

/**
 * Whether the sound of a whole video changed where its sections meet, which its clips' own keys can't say: each is whole
 * in the video, and only a section starts or ends inside it (`clipSoundRevision`, `HEADROOM`).
 */
export function joinedSoundRevised(timeline: Timeline, media: Map<string, MediaAsset>): boolean {
  const audible = audibleTimeline(timeline, media);
  return countClips(audible) > 16 && (masterSoundEffects(timeline).length > 0 || audible.tracks.some(track =>
    track.clips.some(clip => clip.kind === "media" && (isStretched(clip) || openedOnGap(media.get(clip.mediaId))))));
}

/**
 * A long video's sound in 10 s lossless sections, without the effects on the whole mix, from `mixed` (default the
 * whole video). `duration` is the whole timeline's, captions and pictures too. With `headroom` the joined sections
 * have to be raised again (`HEADROOM`).
 */
function sectionMixes(project: Project, audible: Timeline, duration: number, cacheDir: string, media: Map<string, MediaAsset>, headroom: boolean, mixed?: TimeRange) {
  const raw: Timeline = audible.audioEffects?.length ? { ...audible, audioEffects: undefined } : audible;
  // Use the planner's allowance for a nearby cut, with no extra source anchors.
  // If every section holds complete clips, a ripple can reuse their sound without
  // opening another decoder halfway through a take. Preserve the usual boundaries
  // when any take or effect would have to restart inside a clip.
  const cuts = planSegments(project, raw, 10, duration, []);
  const rate = project.settings.sampleRate;
  const joins = cuts.slice(1).map(cut => Math.round(cut.start * rate));
  const wholeClips = raw.tracks.every(track => track.clips.every(clip => {
    const start = Math.round(clip.timelineIn * rate);
    const next = joins[firstIndex(joins, t => t > start)];
    return next === undefined || next >= Math.round(clipEnd(clip) * rate);
  }));
  const ranges = exportSegments(wholeClips ? cuts : planSegments(project, raw, 10, duration), mixed);
  const parts = segmentTimelines(raw, ranges);
  return ranges.map((range, i) => audioMixPlan(project, parts[i]!, range, cacheDir, "mix", media, undefined, undefined, undefined, headroom));
}

/**
 * How many sections are mixed side by side, across every mix under way. A section is one FFmpeg that reads and filters
 * ten seconds of sound on about one core, in 50 to 110 MB. One at a time, the 137 sections of a 23-minute edit took
 * the same core twice over, to measure its loudness and then to play at it, while the rest of the machine had nothing
 * to do: the picture was ready long before. A computer with fewer than eight cores still mixes one at a time.
 */
export const SECTION_MIXERS = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 4)));
let mixers = 0;

async function mixSections(project: Project, mixes: ReturnType<typeof sectionMixes>, opts: ProgramAudioOptions) {
  // A second mix takes what the first has left, and at least the one it always had.
  const workers = Math.max(1, Math.min(mixes.length, opts.concurrency ?? SECTION_MIXERS - mixers));
  mixers += workers;
  try {
    await renderBatch(mixes.length, workers, opts.signal, async (i, signal) => {
      await mixAudio(project, mixes[i]!, { ...opts, signal });
    });
  } finally { mixers -= workers; }
}

/**
 * How many parts of finished soundtracks are encoded side by side, across every one under way. Each takes one core and
 * less memory than a section, so they may have a quarter of the cores up to eight, less what is being mixed. Like
 * every FFmpeg of background work, they step back while the editor plays (`spawnObserver`). A busy computer has two at
 * most: one core more than the single encoder took.
 */
export const SOUND_ENCODERS = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 4)));
let encoders = 0;

/** The most sound that is kept uncompressed while its parts are encoded, in bytes, across every soundtrack under way:
 * about three hours of stereo. */
const MOST_UNCOMPRESSED = 4 * 1024 ** 3;
let uncompressed = 0;

/**
 * Play the whole mix into `file`, `size` bytes of plain samples. Mixing it, and the effects on it, can take as long as
 * the encoding, so a part is encoded as soon as the mix has got to its end.
 */
function writeWhole(args: string[], file: string, size: number, { ffmpegPath, signal }: RenderOptions) {
  const stopped = new AbortController();
  let ended = false;
  const whole = runFfmpeg(["-y", ...args, file], { ffmpegPath, signal: signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal })
    .then(async () => {
      if ((await fs.stat(file)).size !== size) throw new Error("The mixed sound did not last as long as the edit.");
      ended = true;
    });
  // Whoever waits for it hears of a failure.
  whole.catch(() => {});
  return {
    whole,
    async reaches(bytes: number, signal: AbortSignal) {
      while (!ended && await fs.stat(file).then(written => written.size, () => 0) < bytes) {
        await Promise.race([whole, delay(50, undefined, { signal })]);
      }
    },
    async stop() {
      stopped.abort();
      await whole.catch(() => {});
    },
  };
}

/** What the parts of a soundtrack are cut from: its lossless sections, or FFmpeg's arguments to play it once from start to end. */
type SoundSource = { mixes: ReturnType<typeof sectionMixes> } | { play: string[] };

/**
 * Where each encoded part of a soundtrack is kept, beside the sections it is made from, or nothing when they can't be
 * told apart safely. The name says all that decides its bytes: the sections and where it starts and ends in them, how it
 * is encoded, and the FFmpeg that does it. A section made again can sound a little different under its old name, as a
 * cleaned-up voice does, so the name has each file's size and time too.
 */
async function keptParts(mixes: ReturnType<typeof sectionMixes>, sections: (from: number, to: number) => { first: number; last: number; before: number },
  format: (string | number)[], { ffmpegPath, signal }: RenderOptions) {
  try {
    const [build, files] = await Promise.all([
      // All it prints, asked each time: FFmpeg can be replaced while Scarlet runs, by a build with the same version.
      runCapture(resolveFfmpeg(ffmpegPath), ["-version"], { signal }).then(({ stdout }) => stdout.toString()),
      Promise.all(mixes.map(async ({ file }) => {
        const { size, mtimeMs } = await fs.stat(file);
        return [path.basename(file), size, mtimeMs];
      })),
    ]);
    return (from: number, to: number) => {
      const { first, last, before } = sections(from, to);
      const key = hash("sha256", stableStringify(["aac-part-1", build, format, from - before, to - before, files.slice(first, last)]));
      return path.join(path.dirname(mixes[first]!.file), `part-${key}.m4a`);
    };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/**
 * The finished soundtrack encoded in parts side by side, or false when one encoder has to do it, as for a short one, on
 * a small computer or one with others under way, or when anything at all goes wrong here. What it writes plays as one
 * continuous encode.
 */
async function encodeSideBySide(source: SoundSource, samples: number, project: Project,
  bitrate: string, temp: string | undefined, output: string, opts: ProgramAudioOptions): Promise<boolean> {
  const { sampleRate, audioChannels: channels } = project.settings, { ffmpegPath, signal } = opts;
  // The smaller export keeps to one encoder, since too few packets come out the same at 128k. So does the best one, for
  // now: this is the sound of previews, and of the exports that share it.
  if (bitrate !== PROGRAM_AUDIO_BITRATE || output.endsWith(".wav") || samples < MIN_PARTS_SECONDS * sampleRate) return false;
  const workers = Math.min((machineBusy() ? Math.min(2, SOUND_ENCODERS) : SOUND_ENCODERS) - mixers - encoders, opts.concurrency ?? Infinity);
  if (workers < 2) return false;
  encoders += workers;
  const began = Date.now();
  let kept = 0;
  try {
    // An engine that is killed leaves this behind, for a later start to clear by its name (`leftovers.ts`).
    return await withTempDir(temp, "scarlet-sound-", async dir => {
      let part: SoundPart, keep: ((from: number, to: number) => string | undefined) | undefined, playing: ReturnType<typeof writeWhole> | undefined;
      if ("play" in source) {
        // A few clips are mixed in one go, and a limiter or compressor on the whole mix hears all that came before. So
        // either plays once over the whole video. What comes out is kept in the encoder's own format, floating point,
        // which changes no sample and cuts no peak over full scale.
        const frame = channels * 4, size = samples * frame, { bavail, bsize } = await fs.statfs(dir);
        if (uncompressed + size > Math.min(MOST_UNCOMPRESSED, bavail * bsize / 4)) return false;
        uncompressed += kept = size;
        const whole = path.join(dir, "whole.f32"), format = ["-f", "f32le", "-ar", String(sampleRate), "-ac", String(channels)];
        const mix = playing = writeWhole([...source.play, ...format], whole, size, opts);
        part = async (from, to, _name, signal) => {
          await mix.reaches(to * frame, signal);
          return {
            input: [...format, "-skip_initial_bytes", String(from * frame), "-i", whole],
            filter: `atrim=end_sample=${to - from},${sampleClock}`,
          };
        };
      } else {
        const { mixes } = source, ends: number[] = [];
        for (const mix of mixes) ends.push((ends.at(-1) ?? 0) + mix.samples);
        const sections = (from: number, to: number) => {
          const first = firstIndex(ends, end => end > from), last = firstIndex(ends, end => end >= to);
          return { first, last: last + 1, before: first ? ends[first - 1]! : 0 };
        };
        if (workers > 2) keep = await keptParts(mixes, sections, [bitrate, sampleRate, channels], opts);
        part = async (from, to, name) => {
          const { first, last, before } = sections(from, to), list = path.join(dir, `${name}.txt`);
          await fs.writeFile(list, mixes.slice(first, last).map(mix => concatFile(mix.file)).join("\n") + "\n");
          return {
            input: ["-f", "concat", "-safe", "0", "-i", list],
            filter: `atrim=start_sample=${from - before}:end_sample=${to - before},${sampleClock}`,
          };
        };
      }
      let joined: number;
      try {
        const sound = { part, samples, sampleRate, channels, bitrate, dir, output, ffmpegPath, signal };
        // Half of a mix that is still played would be late to start on. Its parts can follow it.
        joined = workers === 2 && !playing ? await encodeInTwo(sound) : await encodeInParts({ ...sound, workers, kept: keep });
        if (joined) await playing?.whole;
      } finally { await playing?.stop(); }
      if (joined) await checkProgramLength(output, sampleRate, samples, opts);
      logRender(() => joined ? `[render] sound encoded parts=${joined} workers=${workers} ms=${Date.now() - began}`
        : `[render] The sound's parts found no safe place to join in ${logElapsed(Date.now() - began)}, so it is encoded in one go.`);
      return joined > 0;
    });
  } catch (error) {
    signal?.throwIfAborted();
    logRender(() => `[render] Encoding the sound in one go after its parts failed: ${logReason(error)}`);
    return false;
  } finally { encoders -= workers; uncompressed -= kept; }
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
    // A short playback window can use one recording out of thousands. Schedule work only
    // for its inputs and keep the original catalog when no copy was selected.
    const copies = new Map<MediaAsset, MediaAsset>();
    await Promise.all(project.media.filter(asset => used.has(asset.id)).map(async asset => {
      const copy = await resolve(asset, opts.signal);
      if (copy && copy !== asset) copies.set(asset, copy);
    }));
    if (copies.size) return await mix({ ...project, media: project.media.map(asset => copies.get(asset) ?? asset) });
  } catch (error) {
    opts.signal?.throwIfAborted();
    logRender(() => `[render] Retrying preview sound from originals: ${String(error).split("\n")[0]}`);
  }
  return mix(project);
}

/** Each original sample is mixed once. One continuous AAC encode keeps priming out of the joins. */
export async function renderProgramAudio(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  const { sampleRate } = project.settings;
  // A partial export needs both the release before it and any lookahead after it, just like playback.
  const whole = wholeVideo(project, timeline);
  const range = opts.exportRange ?? whole;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  const { from, to } = sectionMixSpan(start, end, masterSoundEffects(timeline), sampleRate);
  const skip = start - from;
  const through = Math.min(to, Math.round(whole.end * sampleRate));
  const trim = skip > 0 || through > end ? { skip, samples: end - start } : undefined;
  const mixed = trim ? { start: from / sampleRate, end: through / sampleRate } : opts.exportRange;
  // Resolve only active clips and tracks. Master loudness still measures the entire program.
  const exporting = opts.quality === "delivery" || opts.exportHeight !== undefined;
  const resolved = await applyLevels(project, timeline, cacheDir, mixed, opts, undefined, exporting);
  return withPreviewSound(project, resolved, mixed ?? whole, opts,
    inputs => mixProgram(inputs, resolved, cacheDir, opts, mixed ?? whole, trim));
}

async function mixProgram(project: Project, timeline: Timeline, cacheDir: string, opts: ProgramAudioOptions,
  mixed: TimeRange, trim?: { skip: number; samples: number }): Promise<string> {
  const bitrate = opts.best ? BEST_AUDIO_BITRATE : opts.quality === "preview" && opts.exportHeight !== undefined ? COMPRESSED_AUDIO_BITRATE : PROGRAM_AUDIO_BITRATE;
  const { sampleRate, audioChannels } = project.settings;
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const audible = audibleTimeline(timeline, media);
  const skip = trim?.skip ?? 0;
  const masterEffects = masterSoundEffects(timeline);
  // A short cut list fits one FFmpeg graph. Bound the number of simultaneously open
  // decoders on busy cuts by mixing to sample-counted lossless segments instead.
  const destination = (file: string) => opts.wavDirectory
    ? path.join(opts.wavDirectory, path.basename(file, ".m4a") + ".wav") : file;
  if (countClips(audible) <= 16) {
    const plan = audioMixPlan(project, audible, mixed, cacheDir, "program", media, bitrate, trim);
    return mixAudio(project, { ...plan, file: destination(plan.file) }, opts);
  }
  // Apply master bus effects once across the continuous concatenated soundtrack, never independently per 10 s segment.
  const headroom = masterEffects.length > 0;
  const mixes = sectionMixes(project, audible, timelineDuration(timeline), cacheDir, media, headroom, mixed);
  const files = mixes.map(mix => mix.file);
  const key = hash("sha256", stableStringify([
    "delivery-aac-1", sampleRate, audioChannels, bitrate, files.map(f => path.basename(f)),
    ...(masterEffects.length ? [masterEffects] : []),
    ...(hasRevisedSound(masterEffects) ? ["revised-sound"] : []),
    ...(trim ? [{ trim }] : []),
  ]));
  const file = destination(path.join(cacheDir, "program-" + key + ".m4a"));
  return cachedMix(file, opts, async signal => {
    const warnings: string[] = [];
    await mixSections(project, mixes, { ...opts, signal, onMixWarning: warning => warnings.push(warning) });
    // Another process may have finished the program while its sections were being mixed.
    if (await fileHasContent(file)) return warnings;
    await withTempDir(opts.tempDir, "scarlet-sound-", temp => withStagedFile(file, "part" + path.extname(file), async staged => {
      const list = path.join(temp, "sound.txt");
      await fs.writeFile(list, files.map(concatFile).join("\n") + "\n");
      const chain = [...(headroom ? [`volume=${HEADROOM}`] : []), ...masterChain(masterEffects, project, opts)];
      const totalSamples = mixes.reduce((n, m) => n + m.samples, 0);
      const afChain = chain.length || trim
        ? [
            ...chain,
            ...(skip > 0 ? [`atrim=start_sample=${skip}`, sampleClock] : []),
            `apad,atrim=end_sample=${trim?.samples ?? totalSamples},${sampleClock}`,
          ].join(",")
        : sampleClock;
      const samples = trim?.samples ?? totalSamples;
      const joined = ["-xerror", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:a:0", "-map_chapters", "-1", "-af", afChain];
      const inParts = await encodeSideBySide(chain.length || trim ? { play: joined } : { mixes }, samples, project, bitrate, temp, staged, { ...opts, signal });
      if (!inParts) await runFfmpeg(["-y", ...joined, ...soundOutput(project, staged, ["-c:a", "aac", "-b:a", bitrate])],
        { ffmpegPath: opts.ffmpegPath, signal });
      if (!inParts) await checkProgramLength(staged, sampleRate, samples, { ...opts, signal });
      await publishRenderFile(staged, file, "cache", signal);
    }));
    return warnings;
  });
}

/** The independent lossless soundtrack for a playback section. Give the whole mix its surrounding
 * samples here. Individual clip and track effects get their own history in the graph, also on export. */
export async function renderSectionSound(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, opts: ProgramAudioOptions): Promise<string> {
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  const masterEffects = masterSoundEffects(timeline);
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const { from, to } = sectionMixSpan(start, end, masterEffects, sampleRate);
  const spanRange = { start: from / sampleRate, end: to / sampleRate };
  const resolved = await applyLevels(project, timeline, cacheDir, masterEffects.some(isLoudnessEffect) ? undefined : spanRange, opts, media);
  const audible = audibleTimeline(resolved, media);
  return withPreviewSound(project, audible, spanRange, opts, inputs => {
    const sources = inputs === project ? media : new Map(inputs.media.map(asset => [asset.id, asset]));
    const sound = inputs === project ? audible : audibleTimeline(resolved, sources);
    const clock = sectionClock(sound, range, sampleRate, sources);
    const mixed = { start: spanRange.start, end: spanRange.start + (clock.before + clock.samples + clock.after) / sampleRate };
    const plan = audioMixPlan(inputs, sound, mixed, cacheDir, "section", sources,
      undefined, { skip: clock.before, samples: clock.samples }, clock);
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
  return applyLevels(project, timeline, cacheDir, activeRange, opts);
}

/** Estimate gain from up to ten seconds starting at the first audible clip of `timeline` (the
 * whole mix, one track's scope, or one clip's scope). Keep the sample small enough for a single
 * graph, even in a densely cut opening. The silence value leaves gain alone while keeping the
 * peak limiter when there is no usable sample. */
async function previewLevel(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions, media: Map<string, MediaAsset>, span?: TimeRange) {
  const audible = audibleTimeline(timeline, media);
  let start = Infinity;
  for (const track of audible.tracks) for (const clip of track.clips) start = Math.min(start, clip.timelineIn);
  if (!Number.isFinite(start)) return -70;
  const end = Math.min(start + 10, span?.end ?? wholeVideo(project, timeline).end);
  for (let length = end - start; length >= 0.4; length /= 2) {
    const range = { start, end: start + length };
    const sample = segmentTimelines(audible, [range])[0]!;
    if (countClips(sample) > 16) continue;
    try {
      return await measureLoudness(project, sample, cacheDir, opts, media, range);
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
    await applyLevels(project, timeline, cacheDir, undefined, "check");
    return true;
  } catch (error) {
    if (error === missingLevel) return false;
    throw error;
  }
}

type LoudnessScopeKind = "clip" | "track" | "master";

async function applyLevels(project: Project, timeline: Timeline, cacheDir: string, activeRange: TimeRange | undefined,
  mode: RenderOptions | "check", catalog?: Map<string, MediaAsset>, exporting = false): Promise<Timeline> {
  const needsMaster = timeline.audioEffects?.some(isUnmeasuredLoudness) ?? false;
  const needsScoped = timeline.tracks.some(track =>
    track.kind !== "caption" && !track.muted && (
      (track.effects?.some(isUnmeasuredLoudness) ?? false) ||
      track.clips.some(clip => clip.kind === "media" && clip.enabled !== false && !clip.freezeFrame && clip.volume > 0 && clip.effects.some(isUnmeasuredLoudness))
    ));
  if (!needsMaster && !needsScoped) return timeline;

  const media = catalog ?? new Map(project.media.map(asset => [asset.id, asset]));
  // All scopes in this pass use the same catalog. A different pass may have relinked a source.
  const cached = async (scope: Timeline, range: TimeRange | undefined) => {
    const value = await keptLevel(measurement(project, scope, cacheDir, media, range), exporting);
    if (value === undefined) throw missingLevel;
    return value;
  };
  const read = async (scope: Timeline, range: TimeRange | undefined, kind: LoudnessScopeKind, narrowedClip: boolean) => {
    if (mode === "check") return cached(scope, range);
    if (!mode.temporaryLevels) return measureLoudness(project, scope, cacheDir, mode, media, range, exporting);
    // Every fragment uses the same opening sample for master and track loudness. Don't start
    // a separate temporary measurement for every clip across a whole track or video.
    if (kind === "clip" && !narrowedClip) return -70;
    return previewLevel(project, scope, cacheDir, mode, media, range);
  };
  const eps = 0.5 / project.settings.sampleRate;
  const clipFilter = activeRange && !needsMaster
    ? (clip: Clip) => clipPlacement(clip, activeRange, eps) !== undefined
    : () => true;

  let changed = false;
  const resolvedTracks: Track[] = [];
  for (const track of timeline.tracks) {
    if (!needsScoped || track.kind === "caption" || track.muted) {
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
    const pending: { index: number; clip: MediaClip }[] = [];
    for (const [index, clip] of track.clips.entries()) {
      if (isAudibleClip(clip, media) && resolveClipIf(clip) && clip.effects.some(isUnmeasuredLoudness)) pending.push({ index, clip });
    }
    const narrowedClip = !needsMaster && !resolveTrackLoudness && !!activeRange && pending.length <= 4;
    let nextTrack = track;
    if (pending.length) {
      const resolvedClips = track.clips.slice();
      const resolveClip = async (i: number, level: typeof read) => {
        const { index, clip } = pending[i]!;
        const nextEffects: Effect[] = [];
        for (const effect of clip.effects) {
          if (!isUnmeasuredLoudness(effect)) {
            nextEffects.push(effect);
            continue;
          }
          const scope = clipLoudnessScope(timeline, track, clip, media, [...nextEffects]);
          const measured = scope ? await level(scope.timeline, scope.range, "clip", narrowedClip) : -70;
          nextEffects.push({ ...effect, params: { ...effect.params, measured } });
        }
        resolvedClips[index] = { ...clip, effects: nextEffects };
      };
      // Read independent clips together until a level is missing. Keep complete clips, then
      // resume in order so a cold cache never launches several encoders at once. A track
      // or master effect still waits for all of the levels that feed it.
      if (mode === "check" || (!mode.temporaryLevels && pending.length > 1)) {
        try {
          await renderBatch(pending.length, 8, mode === "check" ? undefined : mode.signal, i => resolveClip(i, cached));
        } catch (error) {
          if (mode === "check" || error !== missingLevel) throw error;
        }
      }
      if (mode !== "check") {
        for (const [i, { index, clip }] of pending.entries()) {
          mode.signal?.throwIfAborted();
          if (resolvedClips[index] === clip) await resolveClip(i, read);
        }
      }
      nextTrack = { ...track, clips: resolvedClips };
      changed = true;
    }
    if (resolveTrackLoudness && nextTrack.effects) {
      const trackAudibleClips = nextTrack.clips.filter((clip): clip is MediaClip => isAudibleClip(clip, media));
      const nextTrackEffects: Effect[] = [];
      for (const effect of nextTrack.effects) {
        if (!isUnmeasuredLoudness(effect)) {
          nextTrackEffects.push(effect);
          continue;
        }
        const scope = trackLoudnessScope(project, timeline, nextTrack, trackAudibleClips, [...nextTrackEffects]);
        const measured = scope ? await read(scope.timeline, scope.range, "track", false) : -70;
        nextTrackEffects.push({ ...effect, params: { ...effect.params, measured } });
      }
      nextTrack = { ...nextTrack, effects: nextTrackEffects };
      changed = true;
    }
    resolvedTracks.push(nextTrack);
  }

  let nextTimeline = changed ? { ...timeline, tracks: resolvedTracks } : timeline;
  if (needsMaster && nextTimeline.audioEffects) {
    const resolvedMaster: Effect[] = [];
    for (const effect of nextTimeline.audioEffects) {
      resolvedMaster.push(isUnmeasuredLoudness(effect)
        ? { ...effect, params: { ...effect.params, measured: await read({ ...nextTimeline, audioEffects: [...resolvedMaster] }, undefined, "master", false) } }
        : effect);
    }
    nextTimeline = { ...nextTimeline, audioEffects: resolvedMaster };
  }
  return nextTimeline;
}

const measuring = new Map<string, SharedAudio<number>>();

function measurement(project: Project, timeline: Timeline, cacheDir: string, media: Map<string, MediaAsset>, range = wholeVideo(project, timeline)) {
  const audible = audibleTimeline(timeline, media);
  const duration = Math.max(timelineDuration(timeline), range.end);
  const { sampleRate, audioChannels } = project.settings;
  const effects = masterSoundEffects(timeline);
  const clock = effects.length && delayedMixClock(audible, range, media);
  const inSections = countClips(audible) > 16;
  // Measurements depend on the same sample placement and source decoding as the mix.
  const key = hash("sha256", stableStringify([`loudness-mix-${DELIVERY_AUDIO_REVISION}`, inSections, sampleRate, audioChannels, sampleCount(range.start, range.end, sampleRate),
    soundInputs(project, audible, range, media), effects, ...(clock ? [clock] : [])]));
  const file = (name: string) => path.join(cacheDir, `loudness-${name}.json`);
  return { file: file(inSections ? hash("sha256", stableStringify([key, { headroom: HEADROOM }])) : key), before: inSections ? file(key) : undefined,
    audible, range, duration, effects };
}

async function savedLevel(file: string): Promise<number | undefined> {
  const kept = await fs.readFile(file, "utf8").then(text => (JSON.parse(text) as { lufs?: unknown }).lufs).catch(() => undefined);
  return typeof kept === "number" && Number.isFinite(kept) ? kept : undefined;
}

/**
 * A level that is measured already. One from before there was `HEADROOM` is too low for a mix over full scale, so an
 * export measures it again. The player and previews keep to it, since the sections finished then play at it.
 */
async function keptLevel({ file, before }: ReturnType<typeof measurement>, exporting: boolean): Promise<number | undefined> {
  return (before && !exporting ? await savedLevel(before) : undefined) ?? savedLevel(file);
}

/** One measurement per mix, shared by background work and exports until the last caller leaves. */
async function measureLoudness(project: Project, timeline: Timeline, cacheDir: string, opts: RenderOptions, media: Map<string, MediaAsset>, span?: TimeRange, exporting = false): Promise<number> {
  const mix = measurement(project, timeline, cacheDir, media, span);
  const { file, audible, range, duration, effects } = mix;
  const kept = await keptLevel(mix, exporting);
  if (kept !== undefined) return kept;
  return shareAudio(measuring, file, opts.signal, async signal => {
    await fs.mkdir(cacheDir, { recursive: true });
    const lufs = await measure(project, audible, range, duration, effects, cacheDir, media, { ...opts, signal });
    await withStagedFile(file, "part.json", async staged => {
      await fs.writeFile(staged, JSON.stringify({ lufs }));
      await publishRenderFile(staged, file, "cache", signal);
    });
    return lufs;
  });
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
    const graph = await buildFilterGraph(project, audible, range, { ...opts, indexedInputs: opts.indexedInputs ?? true, audioOnly: true, pictureOnly: false, audioSamples: samples, audioFilter: ebur128 });
    try {
      ({ stderr } = await withStreamInfoFallback([...loud, ...graph.args, "-f", "null", "-"], opts.signal,
        args => runFfmpeg(args, { ffmpegPath: opts.ffmpegPath, signal: opts.signal })));
    } finally {
      await graph.cleanup();
    }
  } else {
    // The sections the export joins before the loudness this measures, mixed once for both.
    const mixes = sectionMixes(project, audible, duration, cacheDir, media, true);
    if (!mixes.length) return -70;
    await mixSections(project, mixes, opts);
    stderr = await withTempDir(opts.tempDir, "scarlet-loudness-", async temp => {
      const list = path.join(temp, "sound.txt");
      await fs.writeFile(list, mixes.map(mix => concatFile(mix.file)).join("\n") + "\n");
      const chain = [`volume=${HEADROOM}`, ...masterChain(effects, project, opts), `apad,atrim=end_sample=${samples},${sampleClock}`, ebur128];
      return (await runFfmpeg([...loud, "-xerror", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:a:0", "-af", chain.join(","), "-f", "null", "-"],
        { ffmpegPath: opts.ffmpegPath, signal: opts.signal })).stderr;
    });
  }
  const said = /I:\s+(-?\d+(?:\.\d+)?|-inf)\s+LUFS/.exec(stderr.slice(stderr.lastIndexOf("Summary:")));
  if (!stderr.includes("Summary:") || !said) throw new Error("Could not measure the video's loudness.");
  return said[1] === "-inf" ? -70 : Number(said[1]);
}
