/** Resolve source-clock slots on the retained speech. Never move the picture or the sound to fit a slot. */
import assert from "node:assert/strict";
import { clipEnd, pictureOffsets, sourceToTimeline, timelineToSource, type Project, type Timeline } from "../../packages/timeline/src/index.ts";
import { plays, type Placed } from "../../packages/timeline/src/audible.ts";
import { subtract, type Range } from "./intervals.ts";
import type { SourcePlacement } from "./sourceLayout.ts";

export interface Exclusion extends Range { mediaId: string }
type Sync = { basis: "same source clock" | "stable linked dialogue"; soundLeads: number };
export interface Piece extends SourcePlacement, Placed {
  index: number;
  sourceStart: number;
  sourceEnd: number;
  speechSourceStart: number;
  speechSourceEnd: number;
  dialogueClipId: string;
  sync: Sync;
}

function linked(picture: Placed, sound: Placed) {
  // pictureSync allocates track.id + "_dialogue" and appends underscores when the track is occupied.
  return sound.track.kind === "audio" && sound.track.id.startsWith(picture.track.id) &&
    /^_dialogue_*$/.test(sound.track.id.slice(picture.track.id.length)) &&
    !plays(picture.track, picture.clip) && picture.clip.mediaId === sound.clip.mediaId &&
    picture.clip.speed === sound.clip.speed && !picture.clip.speedKeyframes?.length && !sound.clip.speedKeyframes?.length;
}

function measure(timeline: Timeline, cameras: Placed[], audible: Placed[], fps: number) {
  const tolerance = 1.1 / fps;
  const offsets = new Map(pictureOffsets(timeline).map(row => [row.clipId, row]));
  const key = (v: Placed, a: Placed) => JSON.stringify([v.track.id, a.track.id, v.clip.mediaId]);
  const delta = (v: Placed, a: Placed, t: number) => timelineToSource(v.clip, t) - timelineToSource(a.clip, t);
  const groups = new Map<string, Map<string, number>>();
  for (const v of cameras) {
    const row = offsets.get(v.clip.id);
    if (!row || row.trackId !== v.track.id || row.mediaId !== v.clip.mediaId) continue;
    const t = (v.clip.timelineIn + clipEnd(v.clip)) / 2;
    const matches = audible.filter(a => linked(v, a) && a.clip.timelineIn <= t && t < clipEnd(a.clip));
    if (matches.length !== 1) continue; // An ambiguous crossfade is not an independent measurement.
    const a = matches[0]!, id = key(v, a), value = delta(v, a, t);
    if (Math.abs(value - row.soundLeads) > 1e-6) continue;
    // Splitting a picture into several crops must not manufacture corroborating audio clips.
    if (!groups.has(id)) groups.set(id, new Map());
    const votes = groups.get(id)!, old = votes.get(a.clip.id);
    if (old === undefined) votes.set(a.clip.id, value);
    else if (Math.abs(old - value) > tolerance) votes.set(a.clip.id, Infinity);
  }
  const stable = new Map<string, number>();
  const summary = Array.from(groups, ([id, votes]) => {
    const values = [...votes.values()].filter(Number.isFinite).sort((a, b) => a - b);
    const center = values[Math.floor(values.length / 2)];
    const matched = center === undefined ? 0 : values.filter(v => Math.abs(v - center) < tolerance).length;
    // Never infer a correction from a lone take or a collection of contradictory offsets.
    const accepted = center !== undefined && matched >= 3 && matched >= 0.8 * votes.size;
    if (accepted) stable.set(id, center);
    const [cameraTrack, dialogueTrack, mediaId] = JSON.parse(id) as [string, string, string];
    return { cameraTrack, dialogueTrack, mediaId, distinctAudioClips: votes.size, matched, accepted, measuredSoundLeads: center };
  });
  function check(v: Placed, a: Placed, start: number, end: number): Sync | undefined {
    const samples = [start, (start + end) / 2, end].map(t => delta(v, a, t));
    const row = offsets.get(v.clip.id);
    if (samples.every(d => Math.abs(d) < tolerance)) {
      // A neighboring audio handle might line up by accident with a corrected picture.
      if (linked(v, a) && Math.abs(row?.soundLeads ?? 0) >= tolerance) return;
      return { basis: "same source clock", soundLeads: 0 };
    }
    if (!linked(v, a)) return;
    const lead = stable.get(key(v, a));
    if (lead === undefined || samples.some(d => Math.abs(d - lead) >= tolerance) ||
        (row && Math.abs(row.soundLeads - lead) >= tolerance)) return;
    return { basis: "stable linked dialogue", soundLeads: lead };
  }
  return { summary, check };
}

export function alignSources(project: Project, timeline: Timeline, slots: SourcePlacement[], exclusions: Exclusion[] = []) {
  const { fps } = project.settings;
  const assets = new Map(project.media.map(asset => [asset.id, asset]));
  const audible: Placed[] = [], cameras: Placed[] = [];
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media" || !clip.enabled || clip.freezeFrame || clip.reverse) continue;
    const asset = assets.get(clip.mediaId);
    if (!asset || asset.kind !== "video") continue;
    if (plays(track, clip) && asset.hasAudio !== false) audible.push({ clip, track });
    if (track.kind === "video" && !track.hidden && clip.opacity > 0) cameras.push({ clip, track });
  }
  const { summary, check } = measure(timeline, cameras, audible, fps);
  const pieces: Piece[] = [], dropped: (SourcePlacement & { reason: string })[] = [];
  for (const [index, slot] of slots.entries()) {
    const { start, end, mediaId } = slot;
    const blocked = exclusions.filter(x => x.mediaId === mediaId);
    const prior: Piece[] = [];
    const speech = audible.flatMap(({ clip, track }) => {
      if (clip.mediaId !== mediaId) return [];
      const kept = { start: Math.max(start, clip.sourceIn), end: Math.min(end, clip.sourceOut) };
      return subtract([kept], blocked).map(r => ({
        start: Math.max(clip.timelineIn, sourceToTimeline(clip, r.start)),
        end: Math.min(clipEnd(clip), sourceToTimeline(clip, r.end)), clip, track,
      }));
    });
    for (const camera of cameras) {
      const { clip } = camera;
      if (clip.mediaId !== mediaId) continue;
      const hidden = blocked.map(r => ({
        start: sourceToTimeline(clip, Math.max(clip.sourceIn, r.start)),
        end: sourceToTimeline(clip, Math.min(clip.sourceOut, r.end)),
      }));
      for (const sound of speech) {
        const lo = Math.max(clip.timelineIn, sound.start), hi = Math.min(clipEnd(clip), sound.end);
        if (hi <= lo) continue;
        const sync = check(camera, sound, lo, hi);
        if (!sync) continue;
        for (const { start: a, end: b } of subtract([{ start: lo, end: hi }], [...prior, ...hidden])) {
          if (Math.round(a * fps) >= Math.round(b * fps)) continue;
          prior.push({ ...slot, index, ...camera, start: a, end: b, sync, dialogueClipId: sound.clip.id,
            sourceStart: timelineToSource(clip, a), sourceEnd: timelineToSource(clip, b),
            speechSourceStart: timelineToSource(sound.clip, a), speechSourceEnd: timelineToSource(sound.clip, b) });
        }
      }
    }
    if (!prior.length) dropped.push({ ...slot, reason: "No retained matching picture and spoken passage" });
    pieces.push(...prior);
  }
  pieces.sort((a, b) => a.start - b.start);
  for (let i = 1; i < pieces.length; i++) {
    assert(pieces[i - 1]!.end <= pieces[i]!.start + 1e-6, "Different sources overlap in the retained edit");
  }
  return { pieces, dropped, alignment: summary };
}

/**
 * Hold the outgoing reading until the next reading, switching at the picture cut if there is one.
 * Only extend the two already verified pairs, never synthesize a mapping for an intervening take.
 * Return one piece per input so the presenter keeps the crop measured before these short holds.
 */
export function joinReadingFlashes(timeline: Timeline, original: Piece[], readings: ReadonlySet<string>,
  protectedRanges: Exclusion[], fps: number) {
  const eps = 1e-6;
  const sounds = new Map<string, Placed>();
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && plays(track, clip) && !clip.reverse) sounds.set(clip.id, { track, clip });
  }
  function mapped(p: Piece, start: number, end: number) {
    const sound = sounds.get(p.dialogueClipId);
    if (!sound || (p.clip.id !== sound.clip.id && !linked(p, sound)) ||
        start < Math.max(p.clip.timelineIn, sound.clip.timelineIn) - eps ||
        end > Math.min(clipEnd(p.clip), clipEnd(sound.clip)) + eps) return;
    const pictureAt = (t: number) => timelineToSource(p.clip, t);
    const speechAt = (t: number) => timelineToSource(sound.clip, t);
    if ([start, (start + end) / 2, end].some(t => Math.abs(pictureAt(t) - speechAt(t) - p.sync.soundLeads) >= 1.1 / fps)) return;
    return { ...p, start, end, sourceStart: pictureAt(start), sourceEnd: pictureAt(end),
      speechSourceStart: speechAt(start), speechSourceEnd: speechAt(end) };
  }
  const pieces = original.slice(), bridges = [];
  for (let i = 1; i < pieces.length; i++) {
    const left = pieces[i - 1]!, right = pieces[i]!;
    const start = left.end, end = right.start;
    if (end - start <= eps || end - start >= 0.2 - eps || Math.round(start * fps) === Math.round(end * fps) ||
        left.mediaId !== right.mediaId || left.track.id !== right.track.id || left.index + 1 !== right.index ||
        !readings.has(left.file) || !readings.has(right.file) || left.parentFile || right.parentFile ||
        right.speechSourceStart < left.speechSourceEnd - eps) continue;
    const cut = left.clip.id !== right.clip.id;
    if (cut && Math.abs(clipEnd(left.clip) - right.clip.timelineIn) > eps) continue;
    const split = cut ? right.clip.timelineIn : end;
    if (split < start - eps || split > end + eps) continue;
    const a = mapped(left, left.start, split), b = mapped(right, split, right.end);
    if (!a || !b) continue;
    // Protect both clocks, including a reserved interval skipped by a jump cut.
    if (protectedRanges.some(r => r.mediaId === left.mediaId &&
        ((r.start < right.speechSourceStart && r.end > left.speechSourceEnd) ||
         (r.start < right.sourceStart && r.end > left.sourceEnd)))) continue;
    pieces[i - 1] = a;
    pieces[i] = b;
    bridges.push({ start, end, split, mediaId: left.mediaId, outgoing: left.file, incoming: right.file,
      cameraClipIds: [left.clip.id, right.clip.id], dialogueClipIds: [left.dialogueClipId, right.dialogueClipId] });
  }
  return { pieces, bridges };
}
