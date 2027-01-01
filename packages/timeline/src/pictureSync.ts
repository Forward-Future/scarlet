import { detachedAudioClip, makeTrack } from "./builders.js";
import { stableStringify } from "./ids.js";
import { intervalCandidates } from "./intervals.js";
import { trimHead, trimTail, type TimelineOp } from "./ops.js";
import type { TimeRange } from "./schemaBase.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { MediaClip, Timeline, Track } from "./timelineSchema.js";
import { clipEnd, sourceAt, sourceToTimeline, uniqueId } from "./time.js";
import { plays, type Placed } from "./audible.js";

/**
 * Put a recording's picture in time with its own sound. Its sound stays where it is, so every cut placed by ear stays
 * where it was and every recording synced to it by sound stays synced; its picture plays from `soundLeads` seconds
 * later in the recording, so a mouth moves with the words. A clip that plays its own sound first hands the sound to
 * the dialogue track below it (as an audio crossfade does) and goes silent, so its picture can move on its own.
 *
 * The offset is set, not added: a clip that plays beside its own sound is put at `soundLeads` from it whatever it
 * was before, so a second call with another value replaces the first and 0 puts the picture back. A clip with none of
 * its own sound playing beside it has nothing to measure from and moves by the whole of `soundLeads`.
 */

const EPS = 1e-6;

/**
 * The furthest a picture is moved from its own sound to put the two in time (`timeline_picture_sync` takes no more).
 * Further apart than this, a silent clip over its recording's sound is other footage of the recording, not its picture
 * out of time.
 */
export const MAX_PICTURE_OFFSET = 5;

/** Where the sound of picture clips goes when it leaves them: the same track for the same clip, whoever asks. */
function soundTracks(timeline: Timeline) {
  /** Sound placed by this reading, by the track it goes on. */
  const placed = new Map<string, Array<{ start: number; end: number }>>();
  const added = new Set<string>();
  /** The unmuted audio track below a picture track that its sound goes to: its dialogue track, or the next free one after it. */
  return (track: Track, start: number, end: number): { id: string; added?: Track } => {
    for (let id = `${track.id}_dialogue`; ; id += "_") {
      const found = timeline.tracks.find(t => t.id === id);
      if (found && (found.kind !== "audio" || found.muted || found.effects?.some(e => e.enabled !== false))) continue;
      const busy = [...(found?.clips ?? []).map(c => ({ start: c.timelineIn, end: clipEnd(c) })), ...(placed.get(id) ?? [])];
      if (busy.some(b => b.start < end - EPS && b.end > start + EPS)) continue;
      const fresh = !found && !added.has(id);
      if (fresh) added.add(id);
      placed.set(id, [...(placed.get(id) ?? []), { start, end }]);
      return { id, ...(fresh && { added: makeTrack("audio", `${track.name} dialogue`, id) }) };
    }
  };
}

/**
 * The recording's own sound that plays beside a picture clip: at the same speed, across the clip's middle, and no
 * further from it than a picture is ever moved. A close-up from elsewhere in the recording isn't out of time with the talk.
 */
function indexSounds(sounds: readonly Placed[]) {
  // Only silent pictures need the lookup. Overlaps keep the original track and clip order.
  let candidates: ReturnType<typeof intervalCandidates<Placed>> | undefined;
  return (clip: MediaClip) => {
    candidates ??= intervalCandidates(sounds, s => s.clip.timelineIn, s => clipEnd(s.clip));
    const middle = (clip.timelineIn + clipEnd(clip)) / 2;
    return candidates(middle - EPS, middle + EPS).find(s => s.clip.mediaId === clip.mediaId && s.clip.speed === clip.speed &&
      Math.abs(leadOf(clip, s.clip)) <= MAX_PICTURE_OFFSET + EPS)?.clip;
  };
}

/** Seconds a picture clip plays later in its recording than the sound beside it. */
const leadOf = (clip: MediaClip, sound: MediaClip) => {
  const middle = (clip.timelineIn + clipEnd(clip)) / 2;
  return sourceAt(clip, middle) - sourceAt(sound, middle);
};

const mediaOn = (timeline: Timeline, kind: Track["kind"]): Placed[] => timeline.tracks.flatMap(track => track.kind !== kind ? []
  : track.clips.flatMap(clip => clip.kind === "media" ? [{ clip, track }] : []));

export interface PictureOffset {
  clipId: string;
  trackId: string;
  mediaId: string;
  /** Where the clip plays on the timeline. */
  start: number;
  end: number;
  /** Seconds its picture plays later in the recording than its own sound: 0 is as recorded. */
  soundLeads: number;
}

/**
 * How far each picture plays from its own sound: every clip that shows a recording while that recording's sound plays,
 * from the clip itself (0) or from a track beside it. A clip with none of its own sound beside it, or further from it
 * than a picture is ever moved, isn't listed.
 */
export function pictureOffsets(timeline: Timeline): PictureOffset[] {
  const soundBeside = indexSounds(mediaOn(timeline, "audio").filter(p => plays(p.track, p.clip)));
  return mediaOn(timeline, "video").flatMap(({ clip, track }) => {
    if (!clip.enabled) return [];
    const beside = plays(track, clip) ? undefined : soundBeside(clip);
    if (!beside && !plays(track, clip)) return [];
    const soundLeads = beside ? leadOf(clip, beside) : 0;
    return Math.abs(soundLeads) > MAX_PICTURE_OFFSET + EPS ? []
      : [{ clipId: clip.id, trackId: track.id, mediaId: clip.mediaId, start: clip.timelineIn, end: clipEnd(clip), soundLeads }];
  });
}

/**
 * A timeline as it is heard: every picture back in time with its own sound, and that sound on a track of its own.
 * Putting a picture in time with its sound (`pictureSyncOps`) changes neither what is heard nor where anything sits on
 * the timeline, so two versions that differ only by it read the same here. Sound a clip plays itself goes to the track
 * `pictureSyncOps` would hand it to; a silent picture within `MAX_PICTURE_OFFSET` of its own sound plays from where
 * the sound does. For telling what a save took out or moved, never for playing.
 */
export function bySound(timeline: Timeline): Timeline {
  const trackFor = soundTracks(timeline);
  const ids = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
  const handed = new Map<string, MediaClip[]>();
  const fresh: Track[] = [];
  const silent = timeline.tracks.map(track => track.kind !== "video" ? track : { ...track, clips: track.clips.map(clip => {
    if (clip.kind !== "media" || !plays(track, clip)) return clip;
    const to = trackFor(track, clip.timelineIn, clipEnd(clip));
    if (to.added) fresh.push(to.added);
    const id = uniqueId(`${clip.id}_audio`, ids);
    ids.add(id);
    handed.set(to.id, [...(handed.get(to.id) ?? []), detachedAudioClip(clip, id, {}, track.effects)]);
    return { ...clip, volume: 0 };
  }) });
  const apart = [...silent, ...fresh].map(track => handed.has(track.id)
    ? { ...track, clips: [...track.clips, ...handed.get(track.id)!].sort((a, b) => a.timelineIn - b.timelineIn) } : track);
  const sounds = apart.flatMap(track => track.kind !== "audio" ? []
    : track.clips.flatMap(clip => clip.kind === "media" && plays(track, clip) ? [{ clip, track }] : []));
  const soundBeside = indexSounds(sounds);
  return { ...timeline, tracks: apart.map(track => track.kind !== "video" ? track : { ...track, clips: track.clips.map(clip => {
    if (clip.kind !== "media" || !clip.enabled || plays(track, clip)) return clip;
    const beside = soundBeside(clip);
    const lead = beside ? leadOf(clip, beside) : 0;
    return Math.abs(lead) < EPS || Math.abs(lead) > MAX_PICTURE_OFFSET + EPS ? clip
      : { ...clip, sourceIn: clip.sourceIn - lead, sourceOut: clip.sourceOut - lead };
  }) }) };
}

/** What a timeline plays, read as heard, without the names and ids a save gives its clips and tracks. */
function heardForm(timeline: Timeline): unknown {
  const heard = bySound(timeline);
  const tracks = heard.tracks.filter(t => t.clips.length).map(({ name: _n, clips, ...track }) => ({ ...track,
    clips: [...clips].sort((a, b) => a.timelineIn - b.timelineIn).map(({ id: _i, label: _l, shot: _s, ...clip }) => clip) }));
  return JSON.parse(stableStringify([heard.background, heard.captionStyle, tracks]));
}

/** Where a clip sits and plays from, in seconds: what placing a clip by hand leaves a fraction of a frame off. */
const PLACED = new Set(["sourceIn", "sourceOut", "timelineIn"]);

/** The same value, with a clip's place no further off than `within` seconds. */
function near(a: unknown, b: unknown, within: number, key?: string): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= (key && PLACED.has(key) ? within : EPS);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => k in b && near((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], within, k));
}

/**
 * The stretch a save moved when all it did was put pictures in time with their own sound: heard, the video is as it
 * was (to `within` seconds, for a save that placed its clips by hand), and some picture plays from another place
 * against its sound. A to-do it took off or marked done is part of it, as a note about the sync is settled by fixing
 * it. Undefined for any other save, also one that moved a picture and changed something else.
 */
export function pictureSyncOnly(before: Timeline, after: Timeline, within = EPS): TimeRange | undefined {
  const was = new Map(pictureOffsets(before).map(o => [o.clipId, o.soundLeads]));
  const moved = pictureOffsets(after).filter(o => was.has(o.clipId) && Math.abs(o.soundLeads - was.get(o.clipId)!) > Math.max(EPS, within));
  if (!moved.length) return;
  const notes = new Map(before.markers.map(m => [m.id, m]));
  if (!after.markers.every(({ resolved: _r, ...marker }) => {
    const { resolved: _w, ...old } = notes.get(marker.id) ?? { resolved: false };
    return stableStringify(marker) === stableStringify(old);
  })) return;
  if (!near(heardForm(before), heardForm(after), within)) return;
  return { start: Math.min(...moved.map(o => o.start)), end: Math.max(...moved.map(o => o.end)) };
}

export interface PictureFromSound {
  mediaId: string;
  /** The pictures this save moved against their own sound, by where they now play: seconds later in the recording than the sound. */
  moved: Array<{ soundLeads: number; clips: number; from: number; to: number }>;
  /** Where most of the recording's other pictures play against their sound, and how many are there. */
  unmoved?: { soundLeads: number; clips: number };
}

/**
 * Recordings whose picture a save left at more than one distance from its own sound. A picture a save moved is a clip
 * that stayed where it was on the timeline, as long as it was, and plays from another place in its recording: moved by
 * hand clip by clip, a second correction was added to the opening's first one, 13 frames there and 6 everywhere else,
 * where six was meant throughout (2026-11-28). Nothing for a save that moved no picture, or left each recording's at one.
 */
export function unevenPictures(before: Timeline, after: Timeline): PictureFromSound[] {
  const was = new Map(mediaOn(before, "video").map(({ clip }) => [clip.id, clip]));
  const slid = new Set(mediaOn(after, "video").flatMap(({ clip }) => {
    const old = was.get(clip.id);
    return old && old !== clip && old.speed === clip.speed && Math.abs(old.timelineIn - clip.timelineIn) < EPS
      && Math.abs((old.sourceOut - old.sourceIn) - (clip.sourceOut - clip.sourceIn)) < EPS && Math.abs(old.sourceIn - clip.sourceIn) > EPS ? [clip.id] : [];
  }));
  if (!slid.size) return [];
  const ms = (seconds: number) => Math.round(seconds * 1000);
  const byMedia = new Map<string, { moved: PictureOffset[]; unmoved: PictureOffset[] }>();
  for (const offset of pictureOffsets(after)) {
    const of = byMedia.get(offset.mediaId) ?? { moved: [], unmoved: [] };
    (slid.has(offset.clipId) ? of.moved : of.unmoved).push(offset);
    byMedia.set(offset.mediaId, of);
  }
  return [...byMedia].flatMap(([mediaId, { moved, unmoved }]) => {
    if (!moved.length) return [];
    const groups = new Map<number, PictureOffset[]>();
    for (const o of moved) groups.set(ms(o.soundLeads), [...(groups.get(ms(o.soundLeads)) ?? []), o]);
    const counts = new Map<number, number>();
    for (const o of unmoved) counts.set(ms(o.soundLeads), (counts.get(ms(o.soundLeads)) ?? 0) + 1);
    const most = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (groups.size < 2 && (!most || groups.has(most[0]))) return [];
    return [{ mediaId,
      moved: [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 6).map(([at, clips]) => ({ soundLeads: at / 1000, clips: clips.length,
        from: Math.round(Math.min(...clips.map(c => c.start)) * 1000) / 1000, to: Math.round(Math.max(...clips.map(c => c.end)) * 1000) / 1000 })),
      ...(most && { unmoved: { soundLeads: most[0] / 1000, clips: most[1] } }) }];
  });
}

export interface PictureSyncReport {
  /** Clips whose picture moved, and by how much (source seconds, later positive). */
  moved: Array<{ clipId: string; by: number }>;
  /** Clips that handed their sound to a dialogue track. */
  soundMoved: string[];
  /** Clips with none of the recording's sound beside them: moved by the whole offset. */
  pictureOnly: string[];
  /** Clips already at the offset. */
  unchanged: number;
  /** Clips shortened because the recording's picture ends (or starts) before the moved clip would: seconds of picture lost and where. */
  shortened: Array<{ clipId: string; seconds: number; at: number }>;
}

export function pictureSyncOps(timeline: Timeline, media: readonly MediaAsset[], mediaId: string, soundLeads: number): { ops: TimelineOp[]; report: PictureSyncReport } {
  const asset = media.find(m => m.id === mediaId);
  if (!asset) throw new Error(`Media ${mediaId} is not in this project.`);
  if (asset.kind !== "video") throw new Error(`Media ${mediaId} is ${asset.kind}: only a video has a picture to put in time with its sound.`);
  // Only a video known to be silent: one not read yet is still being prepared, which the next line says.
  if (asset.hasAudio === false) throw new Error(`Media ${mediaId} has no sound of its own to put its picture in time with.`);
  const duration = asset.duration;
  if (!duration) throw new Error(`Media ${mediaId} is still being prepared.`);

  const all: Placed[] = timeline.tracks.flatMap(track => track.clips.flatMap(clip =>
    clip.kind === "media" && clip.mediaId === mediaId ? [{ clip, track }] : []));
  const pictures = all.filter(p => p.track.kind === "video" && p.clip.enabled);
  if (!pictures.length) throw new Error(`No clip of ${mediaId} shows its picture in this version.`);
  /** The recording's own sound playing from a clip other than a picture clip that will hand its sound on. */
  const soundBeside = indexSounds(all.filter(p => p.track.kind === "audio" && plays(p.track, p.clip)));

  const report: PictureSyncReport = { moved: [], soundMoved: [], pictureOnly: [], unchanged: 0, shortened: [] };
  const ops: TimelineOp[] = [];
  const ids = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
  const trackFor = soundTracks(timeline);
  const soundTrackFor = (track: Track, start: number, end: number) => {
    const to = trackFor(track, start, end);
    if (to.added) ops.push({ op: "addTrack", track: to.added });
    return to.id;
  };

  for (const { clip, track } of pictures) {
    if (clip.freezeFrame) { report.unchanged++; continue; }
    let current: number | undefined;
    if (plays(track, clip)) {
      // Its sound goes on a track of its own, from where it is now, and the picture goes silent.
      const to = soundTrackFor(track, clip.timelineIn, clipEnd(clip));
      const id = uniqueId(`${clip.id}_audio`, ids);
      ids.add(id);
      ops.push({ op: "addClip", trackId: to, clip: detachedAudioClip(clip, id, {}, track.effects) });
      report.soundMoved.push(clip.id);
      current = 0;
    } else {
      const beside = soundBeside(clip);
      if (beside) current = leadOf(clip, beside);
      else report.pictureOnly.push(clip.id);
    }
    const by = current === undefined ? soundLeads : soundLeads - current;
    const silent = report.soundMoved.at(-1) === clip.id ? { volume: 0 } : {};
    if (Math.abs(by) < EPS) {
      if (silent.volume === 0) ops.push({ op: "updateClip", clipId: clip.id, patch: silent });
      else report.unchanged++;
      continue;
    }
    const shifted = { ...clip, sourceIn: clip.sourceIn + by, sourceOut: clip.sourceOut + by };
    if (Math.min(duration, shifted.sourceOut) - Math.max(0, shifted.sourceIn) <= EPS) {
      throw new Error(`Clip ${clip.id} would have no picture left once moved ${by.toFixed(3)} s.`);
    }
    let start = clip.timelineIn, end = clipEnd(clip);
    // The recording's upper edge is the start of a reversed clip. Use its actual ramp clock to find either edge.
    if (shifted.sourceIn < 0) {
      const at = sourceToTimeline(shifted, 0);
      if (clip.reverse) end = at; else start = at;
    }
    if (shifted.sourceOut > duration) {
      const at = sourceToTimeline(shifted, duration);
      if (clip.reverse) start = at; else end = at;
    }
    if (start > clip.timelineIn) report.shortened.push({ clipId: clip.id, seconds: start - clip.timelineIn, at: clip.timelineIn });
    if (end < clipEnd(clip)) report.shortened.push({ clipId: clip.id, seconds: clipEnd(clip) - end, at: clipEnd(clip) });
    const cut = trimHead(trimTail(shifted, end), start);
    ops.push({ op: "updateClip", clipId: clip.id, patch: { ...silent, sourceIn: Math.max(0, cut.sourceIn),
      sourceOut: Math.min(duration, cut.sourceOut), timelineIn: cut.timelineIn, ...(cut.keyframes && { keyframes: cut.keyframes }),
      ...(cut.sphericalCamera && { sphericalCamera: cut.sphericalCamera }),
      ...(cut.speedKeyframes && { speedKeyframes: cut.speedKeyframes }), ...(cut.volumeKeyframes && { volumeKeyframes: cut.volumeKeyframes }) } });
    report.moved.push({ clipId: clip.id, by });
  }
  return { ops, report };
}
