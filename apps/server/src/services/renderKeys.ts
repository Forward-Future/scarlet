import { createHash } from "node:crypto";
import { statSync, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  captionFaces,
  captionFontStamps,
  captionFonts,
  captionRendererKind,
  DELIVERY_AUDIO_REVISION,
  graphicFileStamp,
  HDR_PICTURE_REVISION,
  hasScopedLoudness,
  hasVisibleCaptions,
  isAudibleClip,
  isLinkedMedia,
  isLoudnessEffect,
  joinedSoundRevised,
  sectionMixSpan,
  lutFileStamps,
  masterSoundEffects,
  mediaFilePath,
  nativePictureKey,
  MissingFilterError,
  missingTextFilterMessage,
  NO_DRAWTEXT,
  PROXY_CLOCK_REVISION,
  RENDER_REVISION,
  segmentKey,
  snapRange,
  transitionPackStamps,
  usesRevisedProxyClock,
  webmAlphaPacks,
  type CaptionFace,
  type CaptionFonts,
  type PreviousMix,
  type SegmentKeyOptions,
} from "@scarlet/render";
import type { Render, RenderEngine, RenderKind } from "@scarlet/shared";
import {
  clipEnd,
  clipRange,
  clock,
  firstIndexBy,
  intervalCandidates,
  mediaSourceWindow,
  planPlaybackSegments,
  planSegments,
  previewPixelHeight,
  planTransitions,
  sha256,
  stableStringify,
  timelineDuration,
  TimelinePlanningError,
  type Clip,
  type Project,
  type Timeline,
  type TimeRange,
  type TransitionJoin,
} from "@scarlet/timeline";
import { engineIsAlive, type Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { errorMessage, rememberLast, sameStamp } from "../util.js";
import { resolveTimeline } from "./timeline.js";

export interface RenderInput {
  projectId: string;
  version: string;
  kind: RenderKind;
  range: TimeRange | null;
  /** Parent section used to plan a shorter playback file. */
  playbackSection?: TimeRange;
  quality: "preview" | "delivery";
  /** A viewer may need this playback fragment next. Its bytes are identical to an opened fragment. */
  speculative?: boolean;
  /** The urgency of this reader can change while playback is in flight. It never changes the bytes. */
  playbackPriority?: "standby" | "next" | "ahead" | "playback";
  hdrPreview?: true;
  temporaryLevels?: true;
  audioOnly?: true;
  changeId?: string;
  exportOptions?: Render["exportOptions"];
  /** Explicit format settings (e.g. from a non-active project version); defaults to the active branch's settings. */
  projectSettings?: Project["settings"];
}

interface RenderWindow {
  key: string;
  timeline: Timeline;
  sourceIds: Set<string>;
}

export interface RenderVersion {
  timeline: Timeline;
  duration: number;
  sourceIds: Set<string>;
  hasLut: boolean;
  fullKeys: Map<string, string>;
  clipsIn?: Array<(start: number, end: number) => Clip[]>;
  /** Where each clip is: its track, and its place there, which is its stacking order. */
  clipsById?: Map<string, { track: number; index: number; clip: Clip }>;
  hasTransitions: boolean;
  /**
   * The version's transition joins, indexed by time. Planned once: the version never changes, and only its sources'
   * lengths and the frame rate, named by `key`, could change the plan.
   */
  joins?: { key: string; overlapping: (start: number, end: number) => TransitionJoin[] };
  windows: Map<string, RenderWindow>;
  normalizedKeys?: Map<string, string>;
  /** The version's playback sections at a frame rate, including the older ten-second plan only on demand. */
  sections?: { fps: number; ranges: TimeRange[]; legacy?: TimeRange[]; limit?: TimelinePlanningError };
}

export type RenderFormat = { height: number; hwaccel: NonNullable<Render["hwaccel"]>; engine?: "scarlet"; accelerateHdrExports?: true };

/** Scarlet's own engine draws only when the editor chose it, with hardware acceleration on. Everything else is FFmpeg's. */
export function drawsWithScarlet(render: { engine?: RenderEngine; hwaccel?: Render["hwaccel"] }): boolean {
  return render.engine === "scarlet" && render.hwaccel !== "none";
}

/**
 * What a playback section reads: the section as asked and the frame-snapped range its cache key names. Older queued
 * sections can have a saved format or endpoints that aren't on a frame, so neither is assumed to hold the other.
 */
export function playbackCoverage(range: TimeRange, fps: number): TimeRange {
  const snapped = snapRange(range, fps);
  return { start: Math.min(snapped.start, range.start), end: Math.max(snapped.end, range.end) };
}

export function workerAlive(ctx: Ctx, pid?: number): boolean {
  return !!pid && engineIsAlive(ctx, pid);
}

/** The engine working on a pending render. A released export keeps its demand mark for the next engine to adopt. */
export function workerPid(render: Pick<Render, "queuePid" | "demandPid" | "export" | "youtubeUploadId">): number | undefined {
  return render.export || render.youtubeUploadId ? render.queuePid : render.queuePid ?? render.demandPid;
}

export const NO_ROOM_TO_RENDER = "There isn’t enough free disk space to render this: free some space, then try again.";

/**
 * Why a render failed, in words the editor can act on. ffmpeg's own output, and the filter graph the renderer adds to
 * it, names files by their place in Scarlet's library and means nothing to the editor: that stays in the log. The
 * queue's own reasons, such as a source that changed while the render waited, are sentences already.
 * `sources`: the files the render read, by the names the editor gave them.
 */
export async function renderFailure(error: unknown, sources: ReadonlyArray<{ name: string; file: string; linked?: boolean }>, what: string): Promise<string> {
  if (error instanceof HttpError || error instanceof MissingFilterError) return error.message;
  const said = `${errorMessage(error)}\n${(error as { stderr?: unknown } | undefined)?.stderr ?? ""}`;
  // Existing projects and headless renders can bypass the desktop import check.
  if (/Unrecognized option '(?:movie_timescale|fps_mode(?::v)?)'/i.test(said))
    return "This copy of FFmpeg can’t preview or export video. Install FFmpeg 5.1 or later, then restart Scarlet and try again.";
  // The renderer checks for drawtext before it draws captions. Anything else that asks for it says so here.
  if (NO_DRAWTEXT.test(said)) return missingTextFilterMessage("draw the video’s captions");
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC" || /no space left on device/i.test(said))
    return NO_ROOM_TO_RENDER;
  // Only the source ffmpeg names is the one it couldn't use.
  const named = sources.find(source => said.includes(source.file) || said.includes(basename(source.file)));
  if (named && !(await stat(named.file).catch(() => undefined))?.size) {
    return named.linked
      ? `Scarlet can’t find “${named.name}” — it may have been moved, renamed, or its drive unplugged. Open Media to locate it.`
      : `Scarlet can’t find “${named.name}” in this project’s files.`;
  }
  if (named && /invalid data|moov atom not found|error opening input|permission denied/i.test(said))
    return `Scarlet can’t read “${named.name}” in this project’s files.`;
  return `Scarlet couldn’t render ${what}. Try once more.`;
}

export function isVideoExport(input: Pick<Render, "kind" | "quality">): boolean {
  return input.kind === "export" || (input.kind === "full" && input.quality === "delivery");
}

/** How far apart two lengths can be and still be the same: a container rounds one. Locate allows as much. */
const LENGTH_SLACK_SECONDS = 0.5;

/**
 * A linked recording can be saved over with a shorter one. The player draws what is left of it, but an export would go
 * black from there and still say it finished, so it stops and names the file. Another take of the same length exports
 * as it is. Pictures have no length, and some audio files only an estimated one: neither is compared.
 * `files`: the source files as just looked up.
 */
export async function assertFootageLasts(ctx: Ctx, project: Project, timeline: Timeline, range: TimeRange | null | undefined,
  files: SourceStats, signal: AbortSignal): Promise<void> {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const used = new Map<string, number>();
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media") continue;
    const seen = track.kind === "video" && !track.hidden && clip.enabled !== false;
    if (!seen && (track.muted || !isAudibleClip(clip, media))) continue;
    const { start, end } = clipRange(clip);
    const from = Math.max(start, range?.start ?? start), to = Math.min(end, range?.end ?? end);
    if (to > from) used.set(clip.mediaId, Math.max(used.get(clip.mediaId) ?? 0, mediaSourceWindow(clip, from - start, to - from).end));
  }
  for (const [id, needed] of used) {
    const asset = media.get(id);
    if (asset?.kind !== "video" || !asset.duration || !asset.fingerprintStamp || !isLinkedMedia(asset)) continue;
    const path = mediaFilePath(ctx.paths.media(project.id), asset), info = files.get(path);
    // Copied back from a backup, a file has other dates but the same size.
    if (!info || info.size === asset.fingerprintStamp.size) continue;
    // One that can't be read is the renderer's to report.
    const length = (await ctx.render.probeMedia(path, signal).catch(() => undefined))?.duration;
    signal.throwIfAborted();
    if (!length || Math.min(needed, asset.duration) <= length + LENGTH_SLACK_SECONDS) continue;
    throw new HttpError(409, "media_shortened", `“${asset.name}” is now ${clock(length)} long, and the video uses it up to ${clock(Math.ceil(needed - 1e-6))}` +
      " — it may have been saved over with a shorter version. Put the longer file back or use less of it, then try again.");
  }
}

// Every render kind can carry mixed sound, even the older preview and proxy requests.
// Expire those files independently of reusable picture sections.
export const ASSEMBLY_REVISION = `-mix${DELIVERY_AUDIO_REVISION}`;

export function withoutOldMix(key: string): string {
  return key.replace(/(?:-mix[3456]|-pts1)(?=-clock\d+$|$)/, "");
}

// Old assemblies can be rebuilt against the same sources after a delivery mix or proxy clock upgrade.
export function sameQueuedSource(previousKey: string, currentKey: string | undefined): boolean {
  if (!currentKey) return false;
  if (currentKey === previousKey) return true;
  const priorAssembly = withoutOldMix(previousKey);
  const priorSourceKey = priorAssembly.replace(/-clock2$/, "");
  return [currentKey, currentKey.replace(ASSEMBLY_REVISION, "")].some(key =>
    key === priorAssembly || key === priorSourceKey + `-clock${PROXY_CLOCK_REVISION}`);
}

function renderOutputHeight(ctx: Ctx, settings: Project["settings"], input: RenderInput): number {
  const projectHeight = settings.height;
  if (input.kind === "export") return Math.min(projectHeight, input.exportOptions?.height ?? projectHeight);
  return input.quality === "delivery" ? projectHeight : previewPixelHeight(settings, ctx.settings().render.previewHeight);
}

export function renderOutputFormat(
  ctx: Ctx,
  project: Pick<Project, "settings">,
  input: RenderInput,
  height = renderOutputHeight(ctx, project.settings, input),
): RenderFormat {
  // The editor's choice holds for exports too: "none" encodes in software, a named device uses that one.
  const { render } = ctx.settings();
  const { hwaccel, accelerateHdrExports } = render;
  const original = input.kind === "export" && input.quality === "delivery" && input.exportOptions?.bestQuality;
  const mac = process.platform === "darwin" && (hwaccel === "auto" || hwaccel === "videotoolbox");
  return { height, hwaccel, ...(drawsWithScarlet(render) && { engine: "scarlet" }), ...(original && mac && accelerateHdrExports && { accelerateHdrExports: true }) };
}

export function renderKeyFor(
  ctx: Ctx,
  project: Pick<Project, "settings">,
  input: RenderInput,
  format = renderOutputFormat(ctx, project, input),
): string {
  const key = sha256(
    stableStringify({
      renderer: RENDER_REVISION,
      ...(input.hdrPreview && { hdrPreview: HDR_PICTURE_REVISION }),
      ...(input.exportOptions?.bestQuality && { hdrPicture: HDR_PICTURE_REVISION }),
      ...(input.audioOnly && { audioOnly: true }),
      ...(input.temporaryLevels && { temporaryLevels: true }),
      ...(input.kind === "full" && input.quality === "delivery" ? { programAudio: 1 } : {}),
      ...(input.kind === "export" ? { exportOptions: input.exportOptions } : {}),
      version: input.version,
      range: input.range,
      ...(input.playbackSection && { playbackSection: input.playbackSection }),
      kind: input.kind,
      quality: input.quality,
      projectId: input.projectId,
      settings: { project: project.settings, ...format },
    }),
  );
  return key + ASSEMBLY_REVISION;
}

export function resolveRenderVersion(
  ctx: Ctx,
  versions: Map<string, RenderVersion>,
  project: Pick<Project, "id" | "head">,
  version: string,
): RenderVersion {
  const key = JSON.stringify([project.id, version === "head" ? project.head : version]);
  const previous = versions.get(key);
  if (previous) {
    versions.delete(key);
    versions.set(key, previous);
    return previous;
  }
  const timeline = resolveTimeline(ctx, project, version);
  const sourceIds = new Set<string>();
  let hasLut = timeline.tracks.some(track => track.effects?.some(effect => effect.enabled && effect.type === "lut"));
  let hasTransitions = false;
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media" || clip.enabled === false) continue;
    sourceIds.add(clip.mediaId);
    if (clip.effects.some(effect => effect.enabled && effect.type === "lut")) hasLut = true;
    if (track.kind === "video" && !track.hidden && clip.transitionIn) hasTransitions = true;
  }
  const entry: RenderVersion = { timeline, duration: timelineDuration(timeline), sourceIds, hasLut, hasTransitions, fullKeys: new Map(), windows: new Map() };
  // A proposal can enqueue a new version within its own database transaction.
  // Keep the open comparison and nearby reviews together. Bound the extra plans by the
  // serialized size we already know, so large projects retain only the original four.
  ctx.db.afterCommit(() => {
    rememberLast(versions, key, entry, 16);
    if (versions.size <= 4) return;
    let budget = 16 * 1024 * 1024;
    const recent = [...versions].reverse();
    for (const [i, [id, { timeline }]] of recent.entries()) {
      budget -= ctx.repos.versions.cachedSize(timeline.projectId, timeline.version) ?? Infinity;
      if (i >= 4 && budget < 0) versions.delete(id);
    }
  });
  return entry;
}

function sectionPlan(entry: RenderVersion, project: Pick<Project, "settings">) {
  const fps = project.settings.fps;
  if (entry.sections?.fps !== fps) {
    try {
      entry.sections = { fps, ranges: planPlaybackSegments(project, entry.timeline) };
    } catch (limit) {
      if (!(limit instanceof TimelinePlanningError)) throw limit;
      // Explicit range renders can still run without assembling playback sections.
      entry.sections = { fps, ranges: [], limit };
    }
  }
  return entry.sections;
}

export function renderVersionSections(entry: RenderVersion, project: Pick<Project, "settings">): TimeRange[] {
  return sectionPlan(entry, project).ranges;
}

/** Playback requests report planning limits, even when an earlier range request couldn't use sections. */
export function playbackRangeAt(entry: RenderVersion, project: Pick<Project, "settings">, time: number, legacy: boolean) {
  const plan = sectionPlan(entry, project);
  if (plan.limit) throw plan.limit;
  const ranges = legacy ? plan.legacy ??= planSegments(project, entry.timeline) : plan.ranges;
  return ranges[firstIndexBy(ranges, range => range.end > time)];
}

/** The clips a transition joins inside `range`, both sides of each join, wherever those clips start or end. */
function transitionClipsIn(entry: RenderVersion, range: TimeRange, project?: Project) {
  const clips = new Set<string>();
  if (!project || !entry.hasTransitions) return clips;
  const sources = project.media.filter(asset => entry.sourceIds.has(asset.id)).map(asset => [asset.id, asset.kind, asset.duration ?? null]);
  const key = stableStringify([project.settings.fps, sources]);
  if (entry.joins?.key !== key) {
    const { joins } = planTransitions(entry.timeline, new Map(project.media.map(asset => [asset.id, asset])), project.settings.fps);
    entry.joins = { key, overlapping: intervalCandidates(joins, join => join.start, join => join.end) };
  }
  for (const join of entry.joins.overlapping(range.start, range.end)) {
    if (join.start >= range.end || join.end <= range.start || join.start === join.end) continue;
    clips.add(join.clipId);
    if (join.outgoingClipId) clips.add(join.outgoingClipId);
  }
  return clips;
}

/**
 * Keep the pictures (including both sides of a transition) and just the sound a section reads.
 * Clips stay whole for filter history and clip loudness. Track loudness needs that track's other
 * audible clips. Only master loudness measures the entire program, including its duration.
 */
export function windowRenderVersion(entry: RenderVersion, range: TimeRange, settings: Project["settings"], project?: Project, pictureOnly = false) {
  const effects = pictureOnly ? [] : masterSoundEffects(entry.timeline);
  if (effects.some(isLoudnessEffect)) return entry;
  const rate = settings.sampleRate;
  const { from, to } = sectionMixSpan(Math.round(range.start * rate), Math.round(range.end * rate), effects, rate);
  const start = Math.min(range.start, from / rate), end = Math.max(range.end, to / rate);
  const transitionClips = transitionClipsIn(entry, range, project);
  const key = JSON.stringify([range, start, end, pictureOnly, [...transitionClips]]);
  const cached = entry.windows.get(key);
  if (cached) return cached;
  const clipsIn = entry.clipsIn ??= entry.timeline.tracks.map(track => intervalCandidates(track.clips, clip => clip.timelineIn, clipEnd));
  const sourceIds = new Set<string>();
  const tracks = entry.timeline.tracks.map((track, i) => {
    const audible = (clip: Clip) => !pictureOnly && track.kind !== "caption" && !track.muted && isAudibleClip(clip);
    const nearby = clipsIn[i]!(start, end);
    const wholeTrack = track.effects?.some(isLoudnessEffect) &&
      nearby.some(clip => audible(clip) && clip.timelineIn < end && clipEnd(clip) > start);
    let candidates = wholeTrack ? track.clips : nearby;
    if (transitionClips.size) {
      // A join's clips can lie outside the window: the picture before it has ended, or the next one hasn't begun.
      const where = entry.clipsById ??= new Map(entry.timeline.tracks.flatMap((t, trackIdx) => t.clips.map((clip, index) => [clip.id, { track: trackIdx, index, clip }] as const)));
      const extra = [...transitionClips].map(id => where.get(id)).filter(found => found?.track === i && !candidates.includes(found.clip));
      if (extra.length) candidates = [...candidates, ...extra.map(found => found!.clip)].sort((a, b) => where.get(a.id)!.index - where.get(b.id)!.index);
    }
    const clips = candidates.filter(clip => {
      if (clip.enabled === false) return false;
      const visible = transitionClips.has(clip.id) || (clip.timelineIn < range.end && clipEnd(clip) > range.start);
      if (!visible && !(audible(clip) && (wholeTrack || (clip.timelineIn < end && clipEnd(clip) > start)))) return false;
      if (clip.kind === "media") sourceIds.add(clip.mediaId);
      return true;
    });
    return { ...track, clips };
  });
  return rememberLast(entry.windows, key, { key, timeline: { ...entry.timeline, tracks }, sourceIds }, 4);
}

/**
 * Source files looked up off the event loop just before the keys that name renders by them (`statSourceFiles`). A file
 * a key needs that isn't here is looked up on the spot.
 */
export type SourceStats = ReadonlyMap<string, Stats | undefined>;

/** Undefined: missing or unreadable. */
function statNow(file: string): Stats | undefined {
  try { return statSync(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

/** A linked file on a drive that's asleep, or on a share that has gone, takes seconds to answer: this doesn't hold the engine meanwhile. */
export async function statSourceFiles(files: Iterable<string>): Promise<Map<string, Stats | undefined>> {
  return new Map(await Promise.all([...new Set(files)].map(async file => [file, await stat(file).catch(() => undefined)] as const)));
}

const captionFacesSeen = new WeakMap<Timeline, Map<string, CaptionFace[]>>();

/** The faces a timeline's visible captions ask for in `range` (`captionFaces`), worked out once per immutable timeline. */
function captionFacesOf(timeline: Timeline, range: TimeRange, settings: Project["settings"]): CaptionFace[] {
  const key = JSON.stringify([range, settings.fps, settings.sampleRate]);
  let seen = captionFacesSeen.get(timeline);
  const known = seen?.get(key);
  if (known) return known;
  const faces = captionFaces(timeline, range, settings);
  if (!seen) captionFacesSeen.set(timeline, seen = new Map());
  rememberLast(seen, key, faces, 4);
  return faces;
}

/**
 * Who draws the captions in `range` and the font files they're drawn in, found as the render finds them
 * (`captionFontStamps`): a style guide's or a project's font can arrive after a render was cached, and so can one
 * installed on this computer. Undefined without visible captions, so the keys of every other video stay as they were.
 */
export function captionInputs(ctx: Ctx, project: Project, timeline: Timeline, range: TimeRange, fonts = projectCaptionFonts(ctx, project), before = false) {
  const { fps, sampleRate } = project.settings;
  if (!hasVisibleCaptions(timeline, range, fps, sampleRate)) return undefined;
  const renderer = captionRendererKind({ chromePath: ctx.options.env?.SCARLET_CHROME || undefined });
  return { renderer, fonts: captionFontStamps(captionFacesOf(timeline, range, project.settings), renderer, fonts, before) };
}

/** Looks up caption fonts in style guides and the project's attachments, and remembers each font it finds. */
export function projectCaptionFonts(ctx: Ctx, project: Pick<Project, "id">): CaptionFonts {
  return captionFonts({ fontDirs: [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)] });
}

// A normalized section can depend on every cut in the project. The queue checks it again when
// starting work and when serving the result. Keep a few digests beyond the lifetime of the larger
// windows. File stamps, external LUTs and caption fonts are still checked on every use.
function playbackSegmentKey(entry: RenderVersion, scope: RenderVersion | RenderWindow, project: Project, range: TimeRange,
  format: SegmentKeyOptions, legacy: boolean): string {
  const { timeline } = scope;
  if (!timeline.audioEffects?.some(isLoudnessEffect) && !timeline.tracks.some(track => track.effects?.some(isLoudnessEffect))) {
    return segmentKey(project, timeline, range, format, undefined, legacy);
  }
  const keys = entry.normalizedKeys ??= new Map();
  const drawn = { ...format, captionRenderer: format.captionRenderer ?? captionRendererKind() };
  const window = "key" in scope ? scope.key : null;
  const signature = sha256(stableStringify([window, project.settings, project.media, range, drawn, legacy]));
  const known = keys.get(signature);
  if (known) return known;
  return rememberLast(keys, signature, segmentKey(project, timeline, range, drawn, undefined, legacy), 16);
}

export type PreviousRenderRevision = PreviousMix | "before-frame-placement" | "before-overlay-end" | "before-native-pictures"
  | "other-renderer" | "before-selection-steps" | "before-selection-steps-other-renderer" | "before-ramp-audio" | "before-ramp-audio-other-renderer"
  | "before-trim-tail" | "before-trim-tail-other-renderer"
  | "before-graphic-hold" | "before-graphic-hold-other-renderer"
  | "before-video-colors" | "before-video-colors-other-renderer"
  | "before-clip-sound" | "before-clip-sound-other-renderer"
  | "before-held-end" | "before-held-end-other-renderer" | "before-range-rows" | "before-range-rows-other-renderer"
  | "before-section-color" | "before-section-color-other-renderer" | "before-on-screen" | "before-on-screen-other-renderer"
  | "before-edge-room" | "before-edge-room-other-renderer";

export function computeRenderContentKey(
  ctx: Ctx,
  versions: Map<string, RenderVersion>,
  project: Project,
  input: RenderInput,
  output: Partial<RenderFormat> = renderOutputFormat(ctx, project, input),
  mode?: "local" | "export",
  legacyTransitions = false,
  sources?: SourceStats,
  previousRevision?: PreviousRenderRevision,
  fonts?: CaptionFonts,
): string | undefined {
  if (input.kind === "export") {
    const source = computeRenderContentKey(ctx, versions, project, { ...input, kind: "full", range: null },
      output, "export", legacyTransitions, sources, previousRevision, fonts);
    return source && "export-v1-" + sha256(stableStringify([source, input.version, input.range, input.exportOptions])) + ASSEMBLY_REVISION;
  }
  const full = input.kind === "full" && input.range === null;
  const previousMix = typeof previousRevision === "number" || previousRevision === "5-before-clock" ? previousRevision : undefined;
  if (!full && ((input.kind !== "segment" && input.kind !== "playback") || input.quality !== "preview" || !input.range)) return undefined;
  const entry = resolveRenderVersion(ctx, versions, project, input.version);
  const range = full ? { start: 0, end: entry.duration } : snapRange(input.playbackSection ?? input.range!, project.settings.fps);
  if (range.end <= range.start) return undefined;
  const settings = ctx.settings().render;
  const hwaccel = output?.hwaccel ?? settings.hwaccel;
  const engine = output.engine;
  const hdr = input.hdrPreview ? "-hdr" : output.accelerateHdrExports ? "-hdr-vt" : "";
  // `nativePictureKey` leaves HDR to the encoder it is given, which isn't chosen yet here.
  const encoder = hwaccel + hdr + (hdr && engine ? "-" + engine : "");
  // Everything older came before the steps of a range too. They are the newest change, so the rules below needn't know them.
  const beforeSelection = (previousRevision !== undefined && previousRevision !== "other-renderer") || legacyTransitions;
  if (previousRevision === "before-selection-steps") previousRevision = undefined;
  else if (previousRevision === "before-selection-steps-other-renderer") previousRevision = "other-renderer";
  // Either picture renderer may have been available when a job was queued.
  const otherRenderer = previousRevision === "other-renderer" || previousRevision === "before-ramp-audio-other-renderer" ||
    previousRevision === "before-trim-tail-other-renderer" || previousRevision === "before-graphic-hold-other-renderer" ||
    previousRevision === "before-video-colors-other-renderer" || previousRevision === "before-range-rows-other-renderer" ||
    previousRevision === "before-clip-sound-other-renderer" || previousRevision === "before-held-end-other-renderer" ||
    previousRevision === "before-section-color-other-renderer" || previousRevision === "before-on-screen-other-renderer" ||
    previousRevision === "before-edge-room-other-renderer";
  const beforeRangeRows = (previousRevision !== undefined && previousRevision !== "other-renderer") || legacyTransitions;
  const beforeEdgeRoom = beforeRangeRows && previousRevision !== "before-range-rows" && previousRevision !== "before-range-rows-other-renderer";
  const beforeOnScreen = beforeEdgeRoom && previousRevision !== "before-edge-room" && previousRevision !== "before-edge-room-other-renderer";
  const beforeSectionColor = beforeOnScreen && previousRevision !== "before-on-screen" && previousRevision !== "before-on-screen-other-renderer";
  const beforeHeldEnd = beforeSectionColor && previousRevision !== "before-section-color" && previousRevision !== "before-section-color-other-renderer";
  const beforeClipSound = beforeHeldEnd && previousRevision !== "before-held-end" && previousRevision !== "before-held-end-other-renderer";
  const beforeColors = beforeClipSound && previousRevision !== "before-clip-sound" && previousRevision !== "before-clip-sound-other-renderer";
  const beforeGraphicHold = beforeColors && previousRevision !== "before-video-colors" && previousRevision !== "before-video-colors-other-renderer";
  const beforeTrimTail = beforeGraphicHold && previousRevision !== "before-graphic-hold" && previousRevision !== "before-graphic-hold-other-renderer";
  const beforeRampAudio = beforeTrimTail && previousRevision !== "before-trim-tail" && previousRevision !== "before-trim-tail-other-renderer";
  const beforeNative = previousRevision !== undefined && beforeRampAudio && !otherRenderer && previousRevision !== "before-ramp-audio";
  const best = input.exportOptions?.bestQuality;
  if (otherRenderer && (input.audioOnly || hwaccel === "none" || input.hdrPreview || best)) return undefined;
  const format = { quality: input.quality, height: output?.height ?? renderOutputHeight(ctx, project.settings, input),
    encoder: input.audioOnly || beforeNative ? encoder
      : nativePictureKey(encoder, { engine, hwaccel, hdrPreview: input.hdrPreview, best }, otherRenderer ? "other-renderer" : undefined) };
  const window = full ? entry : windowRenderVersion(entry, range, project.settings, legacyTransitions ? undefined : project, previousMix === 4);
  // Only during recovery, verify the original, wider set of stamps before upgrading the queued job.
  const scope = previousMix === 4 && (masterSoundEffects(entry.timeline).length || hasScopedLoudness(entry.timeline)) ? entry : window;
  const { timeline, sourceIds } = scope;
  const captions = captionInputs(ctx, project, window.timeline, range, fonts, beforeSectionColor || input.audioOnly || input.exportOptions?.omitCaptions);
  const root = ctx.paths.media(project.id);
  const moves = entry.hasTransitions
    ? window.timeline.tracks.flatMap(track => track.clips.flatMap(clip => clip.kind === "media" && clip.transitionIn || [])) : [];
  const webmPacks = webmAlphaPacks(moves, root), packs = transitionPackStamps(moves, root);
  // The section content as that renderer draws it.
  const drawn = {
    ...format,
    previousMix,
    previousPlacement: previousRevision === "before-frame-placement",
    previousOverlayEnd: previousRevision === "before-overlay-end",
    previousPictureClock: previousRevision === "before-native-pictures",
    assembled: full,
    previousRampAudio: beforeRampAudio,
    previousTrimTail: beforeTrimTail,
    previousGraphicHold: beforeGraphicHold || input.audioOnly,
    previousHeldEnd: beforeHeldEnd || input.audioOnly,
    previousSectionColor: beforeSectionColor || input.audioOnly,
    previousRangeRows: beforeRangeRows || input.audioOnly,
    previousOnScreen: beforeOnScreen || input.audioOnly,
    previousEdgeRoom: beforeEdgeRoom || input.audioOnly,
    webmPacks,
    previousClipSound: beforeClipSound,
    previousColors: beforeColors || input.audioOnly,
    ...(input.hdrPreview || best ? { hdrPicture: HDR_PICTURE_REVISION } : {}),
    ...(captions && { captionRenderer: captions.renderer }),
    previousSelection: beforeSelection || input.audioOnly,
    packs,
  };
  const assets = project.media.filter(asset => sourceIds.has(asset.id)).sort((a, b) => a.id.localeCompare(b.id));
  const luts = entry.hasLut ? lutFileStamps(window.timeline, root, ctx.paths.lutRoots) : [];
  let local = mode !== undefined || !!luts.length || sourceIds.size !== assets.length;
  const files = assets.map(asset => {
    // Unavailable inputs are recorded.
    const path = mediaFilePath(root, asset);
    const stats = sources?.has(path) ? sources.get(path) : statNow(path);
    const graphic = asset.kind === "graphic" ? graphicFileStamp(path, asset, stats) : undefined;
    const file = graphic ?? stats;
    const stamp = asset.fingerprintStamp;
    if (graphic?.localArchiveKey || !asset.hash || !file?.isFile() || (stamp && !sameStamp(file, stamp))) local = true;
    return [asset.id, asset.hash ?? null, asset.path, graphic?.localArchiveKey ?? file?.size, file?.mtimeMs, file?.ctimeMs];
  });
  const pictureInputs = assets.map(a => [a.width, a.height, a.fps, a.hasAlpha, a.previewClock, a.originalPlaybackType]);
  const originals = { ...project, media: assets.map(asset => ({ ...asset, hash: asset.id })) };
  const stamps = files.map(([id, _hash, ...file]) => [id, ...file]);
  const clockSuffix = () => mode !== "export" && input.quality === "preview" &&
    usesRevisedProxyClock(originals, timeline, range, format.height) ? `-clock${PROXY_CLOCK_REVISION}` : "";
  if (full) {
    // The source files and their mutable catalog rows need checking on every use. The
    // immutable version's track serialization and digest can be reused after that check.
    const signature = createHash("sha256").update(stableStringify([mode, project.settings, format, files, assets, luts, webmPacks, packs, legacyTransitions, previousRevision, captions ?? null])).digest("hex");
    const previous = entry.fullKeys.get(signature);
    if (previous) return previous;
    const content = segmentKey(local ? originals : project, timeline, range, drawn, undefined, legacyTransitions);
    const material: unknown[] = ["full-program-v1", project.id, input.quality, content, local ? stamps : files, timeline.tracks];
    material.push(pictureInputs);
    if (local) material.push(input.version, luts);
    if (captions) material.push(captions);
    // A loudness on the whole mix became one gain measured over the whole video: the program mixed with it as it was,
    // changing over the video, isn't reused (`resolveLoudness`).
    if (masterSoundEffects(timeline).some(effect => effect.type === "loudnorm")) material.push({ programAudio: 2 });
    // A track or clip loudness became one gain measured across the full track or clip instead of single-pass loudnorm
    // per section slice: full renders mixed before it aren't reused (`resolveLoudness`).
    if (hasScopedLoudness(timeline)) material.push({ scopedLoudness: 1 });
    // The sound of a video of many clips clicked or fell silent where its sections meet, or was cut flat over full scale.
    if (!beforeClipSound && joinedSoundRevised(timeline, new Map(project.media.map(asset => [asset.id, asset])))) material.push({ joinedSound: 1 });
    const prefix = local ? "local-v1-" : "full-v1-";
    const assembly = mode === "export" ? "" : ASSEMBLY_REVISION;
    const key = prefix + createHash("sha256").update(stableStringify(material)).digest("hex") + assembly + clockSuffix();
    return rememberLast(entry.fullKeys, signature, key, 4);
  }
  // Playback of a newly imported recording can overlap its background hash. The source
  // path and physical stamp identify its bytes both before and after that hash arrives.
  const content = playbackSegmentKey(entry, scope, originals, range, drawn, legacyTransitions);
  return "range-v2-" + sha256(stableStringify([input.kind, input.projectId, input.range,
    ...(input.playbackSection ? [input.playbackSection] : []), content, stamps, luts, pictureInputs, ...(captions ? [captions] : []),
    ...(input.audioOnly ? ["audio-only"] : []), ...(input.temporaryLevels ? [hasScopedLoudness(timeline) ? "temporary-levels-2" : "temporary-levels"] : [])])) +
    ASSEMBLY_REVISION + clockSuffix();
}
