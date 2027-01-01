import { plays } from "./audible.js";
import type { Change } from "./changeSchema.js";
import { sameJson } from "./ids.js";
import { indexBySource, intervalCandidates } from "./intervals.js";
import type { MediaAsset } from "./mediaSchema.js";
import { carriesAudio, clipEnd, sourceAt } from "./time.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";

/**
 * What the saves behind one edit did to the clips it covers, so that dragging its edge moves what the edit laid on the
 * timeline and never trims or removes footage the edit only gave another level, voice cleanup, blur or color.
 */

type Op = Record<string, unknown>;
type SavedChange = Partial<Pick<Change, "id" | "ops" | "timelineEdits" | "fromVersion" | "toVersion" | "appliedOnto" | "appliedVersion" | "author" | "taskId">>;
type FindChange = (id: string) => SavedChange | null | undefined;
type EditAt = { changeId: string; spot: number };
type PlacedClip = { id: string; trackId?: string; mediaId?: string; sourceIn?: number; sourceOut?: number };

/** The clips an edit's saves laid and the ones they found there and changed. */
export interface EditAdjustmentHistory {
  /** Clips any save of the edit laid, the first included: a revision or a moved edge saves only what it changed. */
  added: PlacedClip[];
  /** Clips that were there before and that the edit's saves changed. */
  changed: string[];
  /** Some save kept no steps, so `added` and `changed` were read from the versions either side of the edit. */
  compared?: true;
}

/** The saves of one edit, latest first, back along the edits each took the place of. */
export function editAdjustmentChain(edit: EditAt, find: FindChange): SavedChange[] {
  const chain: SavedChange[] = [];
  const seen = new Set<string>();
  for (let at: EditAt | undefined = edit; at && !seen.has(`${at.changeId}:${at.spot}`);) {
    seen.add(`${at.changeId}:${at.spot}`);
    const change = find(at.changeId);
    if (!change) break;
    if (!chain.includes(change)) chain.push(change);
    at = change.timelineEdits?.[at.spot]?.replaces;
  }
  return chain;
}

/** The versions to compare when a save of the edit kept no steps: before its first save and after its last. */
export function editAdjustmentVersions(edit: EditAt, find: FindChange): { before: string; after: string } | undefined {
  return versionsOf(editAdjustmentChain(edit, find));
}

function versionsOf(chain: readonly SavedChange[]) {
  if (!chain.some(change => !change.ops?.length)) return undefined;
  const first = chain.at(-1)!, last = chain[0]!;
  const before = first.appliedOnto ?? first.fromVersion, after = last.appliedVersion ?? last.toVersion;
  return before && after ? { before, after } : undefined;
}

const record = (value: unknown): Op | undefined => value && typeof value === "object" ? value as Op : undefined;
const isMedia = (clip: Clip): clip is MediaClip => clip.kind === "media";

function placed(clip: unknown, trackId: unknown): PlacedClip[] {
  const c = record(clip);
  if (!c || typeof c.id !== "string") return [];
  return [{
    id: c.id,
    ...(typeof trackId === "string" && { trackId }),
    ...(typeof c.mediaId === "string" && typeof c.sourceIn === "number" && typeof c.sourceOut === "number"
      && { mediaId: c.mediaId, sourceIn: c.sourceIn, sourceOut: c.sourceOut }),
  }];
}

const shared = (a: Pick<MediaClip, "sourceIn" | "sourceOut">, b: Pick<MediaClip, "sourceIn" | "sourceOut">) =>
  Math.min(a.sourceOut, b.sourceOut) - Math.max(a.sourceIn, b.sourceIn);

/** Whether a save of the whole video changed how a clip looks or sounds. Keys move with a split, so only the same piece's are compared. */
function looksChanged(was: Clip, now: Clip): boolean {
  const same = (a: unknown, b: unknown) => sameJson(a ?? null, b ?? null);
  if (was.kind === "caption" && now.kind === "caption") return was.text !== now.text || !same(was.style, now.style);
  if (was.kind === "color" && now.kind === "color") return was.color !== now.color || (was.opacity ?? 1) !== (now.opacity ?? 1);
  if (was.kind !== "media" || now.kind !== "media") return false;
  const look = (c: MediaClip) => [c.volume ?? 1, c.opacity ?? 1, c.transform ?? null, c.mask ?? null, c.effects ?? [], c.blendMode ?? "normal", c.enabled !== false];
  if (!same(look(was), look(now))) return true;
  if (was.id !== now.id || Math.abs(was.sourceIn - now.sourceIn) > 1e-6) return false;
  return !same(was.keyframes ?? [], now.keyframes ?? []) || !same(was.volumeKeyframes ?? [], now.volumeKeyframes ?? [])
    || !same(was.sphericalCamera, now.sphericalCamera);
}

/** Read what a save of the whole video laid and changed. Such a save can give every clip a new id, so footage is known by what it plays. */
function compareVersions(before: Timeline, after: Timeline, added: Map<string, PlacedClip>, changed: Set<string>) {
  const byId = new Map<string, Clip>();
  const byKind = new Map<Track["kind"], MediaClip[]>();
  const shapes: Clip[] = [];
  for (const track of before.tracks) for (const clip of track.clips) {
    byId.set(clip.id, clip);
    if (isMedia(clip)) {
      const list = byKind.get(track.kind);
      if (list) list.push(clip); else byKind.set(track.kind, [clip]);
    } else shapes.push(clip);
  }
  const sources = new Map([...byKind].map(([kind, clips]) => [kind, indexBySource(clips, c => c)]));
  for (const track of after.tracks) for (const clip of track.clips) {
    const own = byId.get(clip.id);
    let was: Clip | undefined = own && own.kind === clip.kind && (!isMedia(own) || !isMedia(clip) || own.mediaId === clip.mediaId) ? own : undefined;
    if (!was && isMedia(clip)) {
      let most = 1e-3;
      for (const other of sources.get(track.kind)?.get(clip.mediaId)?.(clip.sourceIn, clip.sourceOut) ?? []) {
        const overlap = shared(other, clip);
        if (overlap > most) { most = overlap; was = other; }
      }
    } else if (!was) {
      was = shapes.find(c => c.kind === clip.kind && Math.abs(c.timelineIn - clip.timelineIn) < 1e-3 && Math.abs(clipEnd(c) - clipEnd(clip)) < 1e-3);
    }
    if (!was) added.set(clip.id, placed(clip, track.id)[0]!);
    else if (looksChanged(was, clip)) changed.add(clip.id);
  }
}

/** What the saves of one edit laid and changed, the same for the handles shown and for the move saved. */
export function editAdjustmentHistory(edit: EditAt, find: FindChange, read?: (version: string) => Timeline | undefined): EditAdjustmentHistory | undefined {
  const chain = editAdjustmentChain(edit, find);
  if (!chain.length) return undefined;
  const added = new Map<string, PlacedClip>(), changed = new Set<string>();
  const versions = versionsOf(chain);
  const before = versions && read?.(versions.before), after = versions && read?.(versions.after);
  if (before && after) compareVersions(before, after, added, changed);
  // An edge moved by hand whose first save can't be found moved clips that were the edit's to move.
  const root = chain.at(-1)!;
  const orphan = root.author?.type === "human" && !root.taskId && !!root.timelineEdits?.some(e => e.replaces);
  for (const change of chain.toReversed()) {
    const removed = new Set<string>();
    const lay = (clip: PlacedClip) => { if (removed.has(clip.id)) changed.add(clip.id); else added.set(clip.id, clip); };
    for (const op of change.ops ?? []) {
      if (op.op === "addClip") placed(op.clip, op.trackId).forEach(lay);
      else if (op.op === "addTrack") {
        const track = record(op.track);
        if (Array.isArray(track?.clips)) for (const clip of track.clips) placed(clip, track.id).forEach(lay);
      } else if (typeof op.clipId === "string") {
        if (op.op === "removeClip") { removed.add(op.clipId); added.delete(op.clipId); }
        else if (op.op === "splitClip" && typeof op.newClipId === "string") {
          const parent = added.get(op.clipId);
          if (parent) added.set(op.newClipId, { ...parent, id: op.newClipId });
        } else if (op.op === "updateClip" || op.op === "moveClip") {
          if (orphan && change === root) added.set(op.clipId, { id: op.clipId });
          else changed.add(op.clipId);
        }
      }
    }
  }
  return { added: [...added.values()], changed: [...changed].filter(id => !added.has(id)), ...(before && after && { compared: true as const }) };
}

/** A layer a saved shot laid beside the video's own recordings. */
const laidByShot = (clip: Clip) => !!clip.shot && !clip.shot.recording;

/** The track that carries the video: the first with footage of its own, under nothing but what a shot laid there. */
export function footageTrack(timeline: Timeline): Track | undefined {
  const carries = (t: Track) => t.clips.some(c => isMedia(c) && !laidByShot(c));
  return timeline.tracks.find(t => t.kind === "video" && carries(t)) ?? timeline.tracks.find(t => t.kind === "audio" && carries(t));
}

/** How far lip sync moves a picture against its own sound at most, in seconds. */
const LIP_SYNC = 1;
/** The share of the video a lone recording beside it covers when it was recorded along with it. */
const MOST = 0.8;

const straight = (c: MediaClip) => !c.freezeFrame && !c.reverse && !c.speedKeyframes?.length;
const cleansVoice = (effects: MediaClip["effects"] | undefined) => !!effects?.some(e => e.type === "voiceCleanup" && e.enabled !== false);

/** Tells, on one timeline, which clips an edit laid and which are footage it may only roll. */
export function footageGuard(head: Timeline, history: EditAdjustmentHistory, fps: number, media?: readonly MediaAsset[], kind?: string) {
  const near = 1.5 / fps, step = Math.max(0.02, 1 / fps);
  const assets = new Map((media ?? []).map(a => [a.id, a]));
  const main = footageTrack(head);
  const sorted = new Map<Track, MediaClip[]>();
  const clipsOf = (t: Track) => {
    let list = sorted.get(t);
    if (!list) sorted.set(t, list = t.clips.filter(isMedia).sort((a, b) => a.timelineIn - b.timelineIn));
    return list;
  };
  const mainClips = main ? clipsOf(main) : [];
  // Hidden angles keep one recording each where the program switches between cameras.
  const references = head.tracks.filter(t => t === main || (t.kind === "video" && t.hidden));
  const indexes = new Map<Track, ReturnType<typeof intervalCandidates<MediaClip>>>();
  const over = (t: Track, from: number, to: number) => {
    let index = indexes.get(t);
    if (!index) indexes.set(t, index = intervalCandidates(clipsOf(t), c => c.timelineIn, clipEnd));
    return index(from, to).filter(c => Math.min(to, clipEnd(c)) - Math.max(from, c.timelineIn) > 1e-3);
  };
  /** How far `ref`'s recording runs ahead of `clip`'s where both play. */
  const ahead = (ref: MediaClip, clip: MediaClip) => {
    const mid = (Math.max(ref.timelineIn, clip.timelineIn) + Math.min(clipEnd(ref), clipEnd(clip))) / 2;
    return sourceAt(ref, mid) - sourceAt(clip, mid);
  };
  const clock = (c: MediaClip) => c.sourceIn / c.speed - c.timelineIn;
  const inStep = new Map<string, boolean>();

  /** Whether `clip`'s recording keeps one offset against the footage under it on both sides of a cut. */
  function followsCuts(track: Track, clip: MediaClip): boolean {
    for (const ref of references) {
      if (ref === track) continue;
      for (const under of over(ref, clip.timelineIn, clipEnd(clip))) {
        if (!straight(under)) continue;
        const offset = ahead(under, clip);
        const key = `${track.id}|${clip.mediaId}|${ref.id}|${under.mediaId}|${Math.round(offset / step)}`;
        let known = inStep.get(key);
        if (known === undefined) {
          known = false;
          let first: number | undefined;
          search: for (const piece of clipsOf(track)) {
            if (piece.mediaId !== clip.mediaId || !straight(piece)) continue;
            for (const other of over(ref, piece.timelineIn, clipEnd(piece))) {
              if (other.mediaId !== under.mediaId || !straight(other) || Math.abs(ahead(other, piece) - offset) > step) continue;
              if (first === undefined) first = clock(other);
              else if (Math.abs(clock(other) - first) > step) { known = true; break search; }
            }
          }
          inStep.set(key, known);
        }
        if (known) return true;
      }
    }
    return false;
  }

  const silent = (t: Track, c: MediaClip) => {
    const asset = assets.get(c.mediaId);
    return !plays(t, c) || (!!asset && !carriesAudio(asset));
  };

  /** Whether a clip is the video's own footage or sound: the main picture, dialogue, a synced inset or a hidden angle. */
  function isFootage(track: Track, clip: Clip): boolean {
    if (!isMedia(clip) || track.kind === "caption") return false;
    if (track === main || clip.shot?.recording) return true;
    if (track.hidden) return track.kind === "video";
    const asset = assets.get(clip.mediaId);
    if (laidByShot(clip) || clip.freezeFrame || asset?.kind === "image" || asset?.kind === "graphic") return false;
    const sound = track.kind === "audio";
    if (sound && (kind === "voice" || cleansVoice(clip.effects) || cleansVoice(track.effects))) return true;
    if (!main) return false;
    const start = clip.timelineIn, end = clipEnd(clip), length = end - start;
    const under = over(main, start, end);
    const covered = under.reduce((sum, c) => sum + Math.min(end, clipEnd(c)) - Math.max(start, c.timelineIn), 0);
    // A picture where the main track has none is the picture there.
    if (!sound && covered < length / 2) return true;

    if (straight(clip)) {
      // The same recording at the same moment: sound taken off its picture, or the camera again over it.
      const slack = sound ? LIP_SYNC : step;
      if (references.some(ref => ref !== track && over(ref, start, end).some(c => c.mediaId === clip.mediaId && straight(c) && Math.abs(ahead(c, clip)) <= slack))) return true;
      if (followsCuts(track, clip)) return true;
    }

    const list = clipsOf(track), i = list.indexOf(clip);
    const prev = list[i - 1], next = list[i + 1];
    const joined = (a: MediaClip | undefined, b: MediaClip | undefined) => !!a && !!b && a.mediaId === b.mediaId
      && Math.abs(b.timelineIn - clipEnd(a)) <= Math.max(near, a.audioFadeOut, b.audioFadeIn)
      && b.sourceIn >= a.sourceOut - Math.max(near, a.audioFadeOut * a.speed);
    const piece = joined(prev, clip) || joined(clip, next);
    const opens = under.some(c => Math.abs(c.timelineIn - start) <= Math.max(near, clip.audioFadeIn));
    const closes = under.some(c => Math.abs(clipEnd(c) - end) <= Math.max(near, clip.audioFadeOut));
    // Dialogue cut on its own track, and a recording cut where the picture is.
    if (piece && (sound || (opens && closes))) return true;

    const span = mainClips.length ? clipEnd(mainClips.at(-1)!) - mainClips[0]!.timelineIn : 0;
    const throughout = span > 0 && covered >= span * MOST;
    // The sound of a picture that has none of its own. The edit may have silenced that sound itself.
    const heard = !asset || carriesAudio(asset);
    const inset = !sound && (clip.transform?.scale ?? 1) < 0.99;
    if (heard && under.length && under.every(c => silent(main, c)) && (throughout || (opens && closes))
      && (sound || inset || !silent(track, clip))) return true;
    return inset && throughout;
  }

  const addedIds = new Set(history.added.map(c => c.id));
  const changedIds = new Set(history.changed);
  const laidFrom = new Map<string, PlacedClip[]>();
  for (const a of history.added) if (a.mediaId !== undefined) {
    const key = `${a.trackId}|${a.mediaId}`, list = laidFrom.get(key);
    if (list) list.push(a); else laidFrom.set(key, [a]);
  }
  // A piece a later save split off a laid clip has an id of its own.
  const laid = (track: Track, clip: Clip) => addedIds.has(clip.id) || (isMedia(clip) && !changedIds.has(clip.id)
    && !!laidFrom.get(`${track.id}|${clip.mediaId}`)?.some(a => clip.sourceIn >= a.sourceIn! - 1e-3 && clip.sourceOut <= a.sourceOut! + 1e-3));

  const throughoutLaid = new Map<string, boolean>();
  const laidThroughout = (track: Track, clip: MediaClip) => {
    const key = `${track.id}|${clip.mediaId}`;
    let known = throughoutLaid.get(key);
    if (known === undefined) {
      const span = mainClips.length ? clipEnd(mainClips.at(-1)!) - mainClips[0]!.timelineIn : 0;
      const length = clipsOf(track).reduce((sum, c) => c.mediaId === clip.mediaId && laid(track, c) ? sum + clipEnd(c) - c.timelineIn : sum, 0);
      throughoutLaid.set(key, known = span > 0 && length >= span * MOST);
    }
    return known;
  };

  const verdicts = new Map<Clip, boolean>();
  function keeps(track: Track, clip: Clip): boolean {
    let kept = verdicts.get(clip);
    if (kept !== undefined) return kept;
    kept = isFootage(track, clip);
    if (kept && isMedia(clip) && track !== main && !track.hidden && laid(track, clip)) {
      const under = main ? over(main, clip.timelineIn, clipEnd(clip)) : [];
      // Sound handed off a picture the same save silenced is that picture's sound still.
      const handedOff = track.kind === "audio" && straight(clip) && head.tracks.some(t => t.kind === "video" && over(t, clip.timelineIn, clipEnd(clip))
        .some(c => c.mediaId === clip.mediaId && c.volume === 0 && changedIds.has(c.id) && straight(c) && Math.abs(ahead(c, clip)) <= LIP_SYNC));
      // A save that built the video whole laid its dialogue and angles along with the picture, or all through it.
      const built = !!history.compared && ((under.length > 0 && under.every(c => laid(main!, c))) || laidThroughout(track, clip));
      kept = handedOff || built;
    }
    verdicts.set(clip, kept);
    return kept;
  }

  return {
    main,
    /** Whether the edit laid this clip, so its edges are the edit's own. */
    added: (track: Track, clip: Clip) => laid(track, clip) && !keeps(track, clip),
    /** Whether this clip is footage the edit didn't lay: a drag may roll it and nothing else. */
    keeps,
    changed: (clip: Clip) => changedIds.has(clip.id),
  };
}

export type FootageGuard = ReturnType<typeof footageGuard>;
