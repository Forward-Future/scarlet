/**
 * OpenTimelineIO import: bring a timeline edited by hand in DaVinci Resolve
 * back into Scarlet as a new version of the cut.
 *
 * Resolve keeps the edit (which footage, which part, where) but drops
 * Scarlet's own clip data. So each imported clip is matched to a clip in the
 * version that was exported — by Scarlet id when it survived, then by clip
 * name, then by the footage and the part of it used — and inherits that
 * clip's transform, volume, fades and effects. Captions don't survive Resolve
 * either; they are re-timed onto the edited cut through the footage, and
 * captions on footage that was cut are dropped.
 */
import type { TimeRange } from "./schemaBase.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { CaptionClip, Clip, ColorClip, MediaClip, Timeline, Track, Transition } from "./timelineSchema.js";
import type { Project } from "./projectSchema.js";
import { RenderColor } from "./schemaBase.js";
import { Timeline as TimelineSchema, Transition as TransitionSchema } from "./timelineSchema.js";
import { makeMediaClip } from "./builders.js";
import { newId } from "./ids.js";
import { firstIndex, intervalCandidates } from "./intervals.js";
import { makeTimeMap, type TimeMap } from "./rebase.js";
import { clipEnd, MAX_TIMELINE_SECONDS, mergeRanges, timelinePlanningIssue } from "./time.js";

type Json = Record<string, unknown>;

export class OtioImportError extends Error {
  constructor(
    message: string,
    public readonly missing: string[] = [],
  ) {
    super(message);
    this.name = "OtioImportError";
  }
}

const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const schemaOf = (v: unknown) => String(obj(v).OTIO_SCHEMA ?? "").split(".")[0];
/** A list the file leaves out is empty. One that isn't a list means the file is damaged. */
function list(v: unknown, what: string): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new OtioImportError(`This timeline file is damaged: its ${what} aren't a list. Export it again and import the new file.`);
  return v;
}

function seconds(rt: unknown): number {
  const r = obj(rt);
  const rate = Number(r.rate) || 1;
  return (Number(r.value) || 0) / rate;
}
function range(tr: unknown): { start: number; duration: number } {
  const r = obj(tr);
  return { start: seconds(r.start_time), duration: seconds(r.duration) };
}

/** Which version of the cut this OTIO file was exported from (Scarlet writes it into metadata). */
export function otioSourceVersion(otio: unknown): string | undefined {
  const v = obj(obj(obj(otio).metadata).scarlet).version;
  return typeof v === "string" ? v : undefined;
}

function mediaRef(clip: Json): Json {
  const refs = obj(clip.media_references);
  const key = String(clip.active_media_reference_key ?? "DEFAULT_MEDIA");
  return obj(refs[key] ?? clip.media_reference);
}

function basename(path: string): string {
  const clean = path.replace(/\\/g, "/");
  return clean.slice(clean.lastIndexOf("/") + 1).toLowerCase();
}

function decodeFilename(name: string): string {
  try { return decodeURIComponent(name).toLowerCase(); } catch { return name; }
}

/** Keep the same first-match priority as Resolve's path/name/stem fallback.
 * Build filename indexes only when Scarlet media IDs did not survive export. */
function matchProjectMedia(project: Project) {
  const assets = [...project.media].reverse();
  const index = (key: (m: MediaAsset) => string) => new Map(assets.map(m => [key(m), m]));
  const byId = index(m => m.id);
  const indexNames = () => ({
    path: index(m => basename(m.path)), name: index(m => m.name.toLowerCase()),
    idStem: index(m => m.id.toLowerCase()), nameStem: index(m => m.name.toLowerCase().replace(/\.[^.]+$/, "")),
  });
  let names: ReturnType<typeof indexNames> | undefined;
  return (ref: Json) => {
    const id = obj(obj(ref.metadata).scarlet).mediaId;
    const exact = typeof id === "string" && byId.get(id);
    if (exact) return exact;
    const url = String(ref.target_url ?? "");
    if (!url) return;
    names ??= indexNames();
    const raw = basename(url);
    const file = decodeFilename(raw);
    const stem = file.replace(/\.[^.]+$/, "");
    // Older exports and some other editors write an unescaped filename.
    return names.path.get(file) ?? names.path.get(raw) ?? names.name.get(file) ?? names.name.get(raw)
      ?? names.idStem.get(stem) ?? names.nameStem.get(stem);
  };
}

function speedOf(clip: Json): number {
  for (const e of list(clip.effects, "clip effects")) {
    const fx = obj(e);
    if (schemaOf(fx) === "LinearTimeWarp" && Number(fx.time_scalar) > 0) return Number(fx.time_scalar);
  }
  return 1;
}

/** Index once for a round trip. Resolve can drop IDs, repeat names or split a
 * take, so source overlap and unused-clip tie breaks still apply. */
function indexBaseClips(base: Timeline) {
  type Takes = { clips: MediaClip[]; inRange?: ReturnType<typeof intervalCandidates<MediaClip>> };
  type Source = Takes & { ids: Map<string, MediaClip>; names: Map<string, Takes> };
  const sources = new Map<string, Source>();
  const colorsById = new Map<string, ColorClip>();
  const colorsByName = new Map<string, ColorClip | null>();
  for (const track of base.tracks) {
    if (track.kind === "caption") continue;
    for (const clip of track.clips) {
      const name = clip.label ?? clip.id;
      if (clip.kind === "color") {
        colorsById.set(clip.id, clip);
        // A name identifies a generator in a metadata-free export only if it is unique.
        colorsByName.set(name, colorsByName.has(name) ? null : clip);
      }
      if (clip.kind !== "media") continue;
      let source = sources.get(clip.mediaId);
      if (!source) {
        source = { clips: [], ids: new Map(), names: new Map() };
        sources.set(clip.mediaId, source);
      }
      source.clips.push(clip);
      if (!source.ids.has(clip.id)) source.ids.set(clip.id, clip);
      const named = source.names.get(name);
      if (named) named.clips.push(clip);
      else source.names.set(name, { clips: [clip] });
    }
  }
  return { sources, colorsById, colorsByName };
}

function matchBase(sources: ReturnType<typeof indexBaseClips>["sources"], used: Set<string>, preferredIds: Set<string>,
  imported: { name: string; scarletId?: string; mediaId: string; sourceIn: number; sourceOut: number }): MediaClip | undefined {
  const source = sources.get(imported.mediaId);
  if (!source) return;
  const exact = imported.scarletId && source.ids.get(imported.scarletId);
  if (exact) return exact;
  const named = source.names.get(imported.name);
  if (named?.clips.length === 1) return named.clips[0];
  // Resolve can rename every shot to its recording. Look up the overlapping takes
  // in original stacking order, building the index only when names or IDs cannot settle the match.
  const takes = named ?? source;
  const inRange = takes.inRange ??= intervalCandidates(takes.clips, c => c.sourceIn, c => c.sourceOut);
  let best: MediaClip | undefined;
  let bestOverlap = 0;
  let bestRank = -1;
  for (const clip of inRange(imported.sourceIn, imported.sourceOut)) {
    const overlap = Math.min(clip.sourceOut, imported.sourceOut) - Math.max(clip.sourceIn, imported.sourceIn);
    if (overlap <= 0) continue;
    // A linked camera twin may share both its name and its start with a
    // shorter dialogue take. Rank a complete source match before track ties.
    const sameRange = Math.abs(clip.sourceIn - imported.sourceIn) < 1e-6 && Math.abs(clip.sourceOut - imported.sourceOut) < 1e-6;
    const rank = (sameRange ? 2 : 0) + (preferredIds.has(clip.id) ? 1 : 0);
    if (rank < bestRank) continue;
    if (rank > bestRank || overlap > bestOverlap || (overlap === bestOverlap && best && used.has(best.id) && !used.has(clip.id))) {
      bestRank = rank;
      bestOverlap = overlap;
      best = clip;
    }
  }
  return best ?? named?.clips.find(clip => !used.has(clip.id)) ?? named?.clips[0];
}

/** Map each stretch of a caption through its footage. A reordered shot, or a newly inserted gap,
 * can put the surviving stretches in different places on the edited timeline. */
function captionRangeMap(base: Timeline, draft: Timeline, fps: number, map: TimeMap) {
  const back = makeTimeMap(draft, base, fps);
  const edges = new Set<number>();
  for (const timeline of [base, draft]) {
    for (const track of timeline.tracks) for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      const start = timeline === base ? clip.timelineIn : back(clip.timelineIn, "right");
      const end = timeline === base ? clipEnd(clip) : back(clipEnd(clip), "left");
      if (start !== null) edges.add(start);
      if (end !== null) edges.add(end);
    }
  }
  const cuts = [...edges].sort((a, b) => a - b);
  function retained(time: number, side: "left" | "right") {
    const at = map(time, side);
    // A repetition of the same take has the same source time. Keep only this occurrence.
    const original = at === null ? null : back(at, side);
    return original !== null && Math.abs(original - time) < 1e-6 ? at : null;
  }
  return (from: number, to: number): TimeRange[] => {
    const spans: TimeRange[] = [];
    let left = from;
    for (let i = firstIndex(cuts, t => t > from); left < to; i++) {
      const right = Math.min(cuts[i] ?? to, to);
      const start = retained(left, "right"), end = retained(right, "left");
      if (start !== null && end !== null && end > start) spans.push({ start, end });
      left = right;
    }
    // Adjacent pieces of a ripple trim still make one caption. Keep disjoint pieces separate.
    return mergeRanges(spans, 1e-6);
  };
}

function retimeCaption(clip: CaptionClip, ranges: ReturnType<typeof captionRangeMap>, frame: number) {
  const groups = ranges(clip.timelineIn, clip.timelineOut);
  const words = clip.words?.flatMap((word, index) =>
    ranges(Math.max(clip.timelineIn, word.start), Math.min(clip.timelineOut, word.end)).map(span => ({ ...span, text: word.text, index }))
  ).sort((a, b) => a.start - b.start);
  const clips: CaptionClip[] = [];
  let nextWord = 0;
  for (const { start, end } of groups) {
    const first = nextWord;
    while (words && nextWord < words.length && words[nextWord]!.start < end) nextWord++;
    if (end - start < frame || (clip.words?.length && first === nextWord)) continue;
    const piece = { ...clip, id: clips.length ? newId("clip") : clip.id, timelineIn: start, timelineOut: end };
    if (words?.length) {
      const picked = words.slice(first, nextWord);
      piece.words = picked.map(({ index, ...word }) => word);
      // Preserve manual punctuation and line breaks while the same words remain in order.
      if (picked.length !== clip.words!.length || picked.some((word, i) => word.index !== i)) {
        piece.text = picked.map(word => word.text).join(" ");
      }
    }
    clips.push(piece);
  }
  return clips;
}

/** Keyframes timed from `from`'s start, timed instead from a clip of the same footage that reads from `sourceIn` at `speed`. */
function retimedKeys<K extends { time: number }>(keys: K[] | undefined, from: MediaClip, sourceIn: number, speed: number) {
  return keys?.map(k => ({ ...k, time: (from.sourceIn - sourceIn + k.time * from.speed) / speed }));
}

/** Parse OTIO tracks into Scarlet tracks, inheriting looks and IDs from `base`. */
function importOtioTracks(otioTracks: Json[], project: Project, base: Timeline) {
  const missing = new Set<string>();
  const findMedia = matchProjectMedia(project);
  const { sources, colorsById, colorsByName } = indexBaseClips(base);
  const used = new Set<string>();
  const idsTaken = new Set<string>();
  function importedId(match?: Clip | null) {
    const id = match && !idsTaken.has(match.id) ? match.id : newId("clip");
    idsTaken.add(id);
    return id;
  }
  const baseByKind = { video: base.tracks.filter((t) => t.kind === "video"), audio: base.tracks.filter((t) => t.kind === "audio") };
  const audioIds = new Set(baseByKind.audio.flatMap(track => track.clips.map(clip => clip.id)));
  const videoIds = new Set(baseByKind.video.flatMap(track => track.clips.map(clip => clip.id)));
  const importedNames = new Set(otioTracks.map(t => `${String(t.kind ?? "Video").toLowerCase()}/${String(t.name)}`));
  const independentAudio = new Set<string>();
  const linkedOwners = new Map<Track, string>();
  const pictureOwners = new Map<Track, string>();
  const counters = { video: 0, audio: 0 };
  const tracks: Track[] = [];

  for (const ot of otioTracks) {
    const kind = String(ot.kind ?? "Video").toLowerCase() === "audio" ? "audio" : "video";
    const scarletTrack = obj(obj(ot.metadata).scarlet);
    const positional = baseByKind[kind][counters[kind]];
    const named = baseByKind[kind].filter(track => track.name === ot.name);
    const baseTrack =
      (typeof scarletTrack.id === "string" ? baseByKind[kind].find(t => t.id === scarletTrack.id) : undefined) ??
      (named.length === 1 ? named[0] : undefined) ??
      (positional && (positional.name === ot.name || !importedNames.has(`${kind}/${positional.name}`)) ? positional : undefined);
    // Resolve may discard Scarlet metadata but retain the generated lane name.
    const soundName = String(ot.name ?? "").replace(/ \(layer \d+\)$/, "");
    const namedOwners = kind === "audio" && !named.length ? baseByKind.video.filter(t => soundName === `${t.name} sound`) : [];
    const soundOf = kind !== "audio" ? undefined : typeof scarletTrack.soundOf === "string" ? scarletTrack.soundOf
      : namedOwners.length === 1 ? namedOwners[0]!.id : undefined;
    const original = soundOf ? baseByKind.video.find(t => t.id === soundOf) : baseTrack;
    const preferredIds = original ? new Set(original.clips.map(c => c.id)) : videoIds;
    counters[kind]++;
    const track: Track = {
      id: !soundOf && baseTrack && !tracks.some((t) => t.id === baseTrack.id) ? baseTrack.id : newId("trk"),
      kind,
      name: String(ot.name || baseTrack?.name || `${kind === "video" ? "V" : "A"}${counters[kind]}`),
      // A track turned off in the file is a hidden picture track or a muted sound track; one turned on is shown or heard.
      muted: kind === "audio" && typeof ot.enabled === "boolean" ? !ot.enabled : baseTrack?.muted ?? false,
      hidden: kind === "video" && typeof ot.enabled === "boolean" ? !ot.enabled : baseTrack?.hidden ?? false,
      ...(original?.effects && { effects: original.effects }),
      clips: [],
    };
    if (soundOf) linkedOwners.set(track, soundOf);
    if (kind === "video") {
      const parent = baseByKind.video.filter(t => soundName === t.name);
      pictureOwners.set(track, typeof scarletTrack.id === "string" ? scarletTrack.id
        : named.length === 1 ? named[0]!.id : parent.length === 1 ? parent[0]!.id : track.id);
    }
    let cursor = 0;
    let pendingTransition: { exact?: Transition; duration?: number } | undefined;
    for (const raw of list(ot.children, "clips")) {
      const item = obj(raw);
      const schema = schemaOf(item);
      if (schema === "Transition") {
        // Transitions overlap neighbours and take no track time. Carry them onto the incoming video clip.
        if (kind === "video") {
          const parsed = TransitionSchema.safeParse(obj(obj(item.metadata).scarlet).transition);
          if (parsed.success) {
            pendingTransition = { exact: parsed.data };
          } else {
            const dur = seconds(item.in_offset) + seconds(item.out_offset);
            if (Number.isFinite(dur) && dur > 0) {
              pendingTransition = { duration: Math.min(3, Math.max(0.05, Math.round(dur * 1000) / 1000)) };
            }
          }
        }
        continue;
      }
      // A clip with no range of its own plays all of its footage, from the footage's own start.
      const sr = item.source_range == null ? { start: 0, duration: seconds(obj(mediaRef(item).available_range).duration) } : range(item.source_range);
      const unusable = () => new OtioImportError(`This timeline has a ${schema === "Gap" ? "gap" : "clip"}${item.name ? ` (${String(item.name)})` : ""} whose start or length isn't a time Scarlet can use. Export it again and import the new file.`);
      // A length moves everything after it on the track. A start matters only where footage is read from it, below.
      if ((schema === "Gap" || schema === "Clip") && !(sr.duration >= 0 && Number.isFinite(sr.duration))) throw unusable();
      if (schema === "Gap") {
        pendingTransition = undefined;
        cursor += sr.duration;
        if (cursor > MAX_TIMELINE_SECONDS) throw new OtioImportError("A Scarlet timeline can be up to 24 hours long.");
        continue;
      }
      if (schema !== "Clip") continue;
      const incomingTransition = kind === "video" ? pendingTransition : undefined;
      pendingTransition = undefined;
      const at = cursor;
      const speed = speedOf(item);
      const sc = obj(obj(item.metadata).scarlet);
      // OTIO counts an item's length on its track before its time warp, so a retimed clip takes its range's duration
      // and plays that times its speed of footage. Scarlet files from before `retimedLength` wrote the footage's length,
      // and a clip with no range plays all of its footage.
      const rangeIsFootage = speed !== 1 && (item.source_range == null || (typeof sc.clipId === "string" && sc.retimedLength !== "timeline"));
      const length = rangeIsFootage ? sr.duration / speed : sr.duration;
      const footage = rangeIsFootage ? sr.duration : sr.duration * speed;
      cursor += length;
      if (!Number.isFinite(speed) || !Number.isFinite(cursor) || cursor > MAX_TIMELINE_SECONDS) throw new OtioImportError("A Scarlet timeline can be up to 24 hours long and needs a finite playback speed.");
      if (item.enabled === false) continue;
      const ref = mediaRef(item);
      const name = String(item.name ?? "");
      const scarletId = typeof sc.clipId === "string" ? sc.clipId : undefined;
      const refSchema = schemaOf(ref);
      if (refSchema === "GeneratorReference") {
        const params = obj(ref.parameters);
        if (String(ref.generator_kind ?? "").toLowerCase().includes("solid") && kind === "video") {
          const color = RenderColor.safeParse(params.color ?? "#000000");
          if (!color.success) throw new OtioImportError("The solid-color generator contains an invalid color.");
          const match = (scarletId && colorsById.get(scarletId)) || colorsByName.get(name);
          track.clips.push({ ...match, id: importedId(match), kind: "color", timelineIn: at, timelineOut: cursor,
            color: color.data, opacity: match?.opacity ?? 1, enabled: true });
        }
        continue;
      }
      const asset = findMedia(ref);
      if (!asset) {
        missing.add(decodeFilename(basename(String(ref.target_url ?? item.name ?? "unknown"))) || String(item.name ?? "unknown"));
        continue;
      }
      // A clip's range is on its footage's own clock, and another editor starts that clock at the camera's timecode,
      // such as 01:00:00:00. Scarlet counts from the footage's first frame. The two starts can be written at
      // different rates, so a clip on the first frame may come out a rounding error before it.
      const fromStart = item.source_range == null ? 0 : sr.start - seconds(obj(ref.available_range).start_time);
      const sourceIn = Math.abs(fromStart) < 1e-6 ? 0 : fromStart;
      if (!(sourceIn >= 0 && Number.isFinite(sourceIn + footage))) throw unusable();
      const sourceOut = sourceIn + footage;
      const match = matchBase(sources, used, preferredIds, { name, scarletId, mediaId: asset.id, sourceIn, sourceOut });
      if (match) used.add(match.id);
      const id = importedId(match);
      if (kind === "audio" && match && audioIds.has(match.id)) independentAudio.add(id);
      const transitionIn: Transition | undefined = incomingTransition?.exact
        ?? (incomingTransition?.duration !== undefined
          ? (match?.transitionIn
            ? { ...match.transitionIn, duration: incomingTransition.duration }
            : { type: "dissolve", duration: incomingTransition.duration, direction: "left" })
          : undefined);
      const inherited: Partial<MediaClip> = match
        ? {
            label: match.label,
            transform: match.transform,
            ...(match.mask ? { mask: match.mask } : {}),
            keyframes: retimedKeys(match.keyframes, match, sourceIn, speed),
            volumeKeyframes: retimedKeys(match.volumeKeyframes, match, sourceIn, speed),
            opacity: match.opacity,
            volume: match.volume,
            audioTrack: match.audioTrack,
            audioFadeIn: match.audioFadeIn,
            audioFadeOut: match.audioFadeOut,
            videoFadeIn: match.videoFadeIn,
            videoFadeOut: match.videoFadeOut,
            effects: match.effects,
            ...(transitionIn ? { transitionIn } : {}),
          }
        : { label: name || undefined, ...(transitionIn ? { transitionIn } : {}) };
      track.clips.push(makeMediaClip(asset.id, sourceIn, sourceOut, at, { ...inherited, id, speed }));
    }
    // Unedited Scarlet overflow lanes can share their original track again.
    // Other editors may remove the metadata; the parallel tracks still play in place.
    const previous = tracks.at(-1);
    if (typeof scarletTrack.layer === "number" && previous && previous.id === scarletTrack.id && previous.kind === kind &&
        track.name === `${previous.name} (layer ${scarletTrack.layer + 1})`) {
      previous.clips.push(...track.clips);
    } else {
      tracks.push(track);
    }
  }

  if (missing.size) {
    throw new OtioImportError(`The timeline uses footage Scarlet doesn't have: ${[...missing].join(", ")}. Add those files under Media first, then import again.`, [...missing]);
  }
  return { tracks, independentAudio, linkedOwners, pictureOwners };
}

/** Drop audio-track clips that duplicate the linked sound already carried by an audible video clip. */
function stripLinkedAudioTwins(tracks: Track[], base: Timeline, independentAudio: ReadonlySet<string>, linkedOwners: ReadonlyMap<Track, string>,
  pictureOwners: ReadonlyMap<Track, string>, exportedOwners: string[], fps: number): Track[] {
  const videoClips = tracks.filter((t) => t.kind === "video" && !t.muted).flatMap((t) => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.volume > 0));
  const halfFrame = 0.5 / fps;
  const pictureStarts = intervalCandidates(videoClips, v => v.timelineIn, v => v.timelineIn);
  const sameSound = (v: MediaClip, c: MediaClip) => v.mediaId === c.mediaId && v.speed === c.speed &&
    Math.abs(v.timelineIn - c.timelineIn) < halfFrame && Math.abs(v.sourceIn - c.sourceIn) < halfFrame &&
    Math.abs(v.sourceOut - c.sourceOut) < halfFrame;

  // A generated sound lane is the authoritative mix after a hand edit. Fold only unmuted, unchanged twins back
  // into their own picture. A removed, muted or trimmed twin must silence the picture's original embedded sound.
  for (const owner of new Set([...exportedOwners, ...linkedOwners.values()])) {
    const clips = tracks.filter(t => pictureOwners.get(t) === owner)
      .flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.volume > 0));
    const at = intervalCandidates(clips, c => c.timelineIn, c => c.timelineIn);
    const folded = new Set<string>();
    for (const [lane, id] of linkedOwners) {
      if (id !== owner || lane.muted) continue;
      lane.clips = lane.clips.filter(c => {
        if (c.kind !== "media") return true;
        const twin = at(c.timelineIn - halfFrame, c.timelineIn + halfFrame).find(v => !folded.has(v.id) && v.volume === c.volume && sameSound(v, c));
        if (!twin) return true;
        folded.add(twin.id);
        return false;
      });
    }
    for (const c of clips) if (!folded.has(c.id)) c.volume = 0;
  }
  for (const t of tracks) {
    if (t.kind !== "audio" || linkedOwners.has(t)) continue;
    t.clips = t.clips.filter((c) => {
      if (c.kind !== "media" || independentAudio.has(c.id)) return true;
      return !pictureStarts(c.timelineIn - halfFrame, c.timelineIn + halfFrame).some(v => v.volume > 0 && sameSound(v, c));
    });
  }
  return tracks.filter((t) => t.kind !== "audio" || t.clips.length || base.tracks.some((b) => b.id === t.id));
}

/** Re-time captions and markers from `base` onto `draft` through surviving footage. */
function retimeCaptionsAndMarkers(base: Timeline, draft: Timeline, linked: ReadonlyMap<Track, string>, fps: number): Timeline {
  const captions = base.tracks.filter(t => t.kind === "caption");
  if (!captions.length && !base.markers.length) return draft;
  // Captions and chapters follow the picture when its generated sound lane was hand-trimmed independently.
  const linkedIds = new Set([...linked.keys()].map(track => track.id));
  const timing = { ...draft, tracks: draft.tracks.filter(t => !linkedIds.has(t.id)) };
  const map = makeTimeMap(base, timing, fps);
  let captionRange: ReturnType<typeof captionRangeMap> | undefined;
  // Shorter than a frame of this project can't show. Mapping can leave an exact frame a few ulps short.
  const frame = 1 / fps - 1e-6;
  const captionTracks: Track[] = captions.map((t) => ({
    ...t,
    clips: t.clips.flatMap(c => {
      if (c.kind !== "caption") return [];
      captionRange ??= captionRangeMap(base, timing, fps, map);
      return retimeCaption(c, captionRange, frame);
    }),
  }));
  const markers = base.markers.flatMap((m) => {
    const time = map(m.time);
    return time === null ? [] : [{ ...m, time, end: m.end !== undefined ? (map(m.end) ?? undefined) : undefined }];
  });
  return TimelineSchema.parse({ ...draft, tracks: [...draft.tracks, ...captionTracks], markers });
}

/**
 * Build a Scarlet timeline from an OTIO document, using `base` (the version
 * that was exported) for clip looks, track ids and captions.
 */
export function fromOtio(otio: unknown, project: Project, base: Timeline): Timeline {
  const root = obj(otio);
  if (schemaOf(root) !== "Timeline") throw new OtioImportError("This isn't an OpenTimelineIO timeline (.otio). In Resolve use File → Export → Timeline… and pick OpenTimelineIO.");
  const stack = obj(root.tracks);
  const otioTracks = list(stack.children, "tracks").map(obj).filter((t) => schemaOf(t) === "Track");
  const { tracks, independentAudio, linkedOwners, pictureOwners } = importOtioTracks(otioTracks, project, base);
  const owners = obj(obj(root.metadata).scarlet).soundTracks;
  const audioTracks = stripLinkedAudioTwins(tracks, base, independentAudio, linkedOwners, pictureOwners,
    Array.isArray(owners) ? owners.filter((o): o is string => typeof o === "string") : [], project.settings.fps);
  const draft = TimelineSchema.parse({ ...base, version: "draft", parent: base.version, tracks: audioTracks, markers: [] });
  const issue = timelinePlanningIssue(draft);
  if (issue) throw new OtioImportError(issue);
  return retimeCaptionsAndMarkers(base, draft, linkedOwners, project.settings.fps);
}
