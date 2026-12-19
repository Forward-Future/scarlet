import { isBlankCaption } from "./captions.js";
import { planCutReview } from "./cutReview.js";
import { sameJson as equal, stableStringify } from "./ids.js";
import { followJoinFades, replayJoinFades } from "./joinCrossfade.js";
import { applyOps, shiftClip, splitFrom, TimelineOp } from "./ops.js";
import { conflict, HistoryConflict, mergeFields, mergeItems } from "./mergeItems.js";
import { clipOver, clipsById, mergeSave, sameClock, settled, withCopiedSound, withTimesOf } from "./mergeSave.js";
import { endPieces, followLooks, putBackCut } from "./putBack.js";
import { assignSpots, replayOps, changedSpots, rangesOverlapWithin, planApply, makeTimeMap } from "./rebase.js";
import { placedOver } from "./replayOps.js";
import { Transform, WritableTimeline, type CaptionClip, type Clip, type Timeline } from "./timelineSchema.js";
import type { Change } from "./changeSchema.js";
import { clipEnd, mainFootage, sourceAt } from "./time.js";
import { REBASE_EPS, removedJoins } from "./timeMap.js";

export { HistoryConflict };

interface VersionLink { version: string; parent: string | null; revertsVersion?: string }

/** Walk just this branch. Undoing a revert makes its target effective again. */
export function historyLineage(versions: VersionLink[], head: string | null) {
  const index = new Map(versions.map(v => [v.version, v]));
  const lineage = new Set<string>();
  const undone = new Set<string>();
  let cursor = head && index.get(head);
  while (cursor && !lineage.has(cursor.version)) {
    lineage.add(cursor.version);
    if (cursor.revertsVersion && !undone.has(cursor.version)) undone.add(cursor.revertsVersion);
    cursor = cursor.parent && index.get(cursor.parent);
  }
  return { lineage, undone };
}

/** The edits `version` has that were undone since, on the way to the head whose history is `now`. */
export function undoneSince(versions: VersionLink[], now: ReturnType<typeof historyLineage>, version: string): string[] {
  if (!now.undone.size || !now.lineage.has(version)) return [];
  const then = historyLineage(versions, version);
  return [...now.undone].filter(id => then.lineage.has(id) && !then.undone.has(id));
}

/**
 * The clips and markers those edits had laid on the video. One of them can be on the head all the same: it came back with
 * an earlier version.
 */
export function laidByUndone(versions: HistoryEntry[], now: ReturnType<typeof historyLineage>, version: string, change: (id: string) => Change | null): Set<string> {
  const undone = new Set(undoneSince(versions, now, version));
  const ops = undone.size ? versions.flatMap(v => undone.has(v.version) && !v.revertsVersion && v.changeId ? change(v.changeId)?.ops ?? [] : []) : [];
  return new Set((ops as unknown as TimelineOp[]).flatMap(op => op.op === "addClip" ? [op.clip.id] : op.op === "addTrack" ? op.track.clips.map(c => c.id)
    : op.op === "addMarker" ? [op.marker.id] : []));
}

/** The tolerance a ripple reads two times as meeting within (MEET in ops.ts): a clip this short has no footage in it. */
const NO_LENGTH = 1e-9;

function layoutClip(c: Clip) {
  return [c.id, c.kind, c.timelineIn, c.kind === "media" ? [c.mediaId, c.sourceIn, c.sourceOut, c.speed] : c.timelineOut];
}

function layout(t: Timeline) {
  return t.tracks.map(track => [track.id, track.kind, track.clips.map(layoutClip)]);
}

/**
 * Whether an edit put a marker somewhere: added one, or moved one's time or end. Such a marker is placed on footage, so
 * it has to be replayed onto a cut that moved. One whose other fields changed (a to-do ticked off, its words) merges
 * by its id. Six B-roll to-dos filled at once each added a graphic and ticked off its own to-do, and every save that
 * landed after another was refused as depending on its timing: four of them were made again (2026-11-30).
 */
function markersPlaced(base: Timeline, next: Timeline) {
  const before = new Map(base.markers.map(m => [m.id, m]));
  return next.markers.some(m => {
    const was = before.get(m.id);
    return !was || was.time !== m.time || was.end !== m.end;
  });
}

/** Whether an edit moved the footage under a clip or marker only `onto` has. Merged by its id, that would stay where it was. */
function leavesBehind(base: Timeline, next: Timeline, onto: Timeline, fps: number) {
  const placed = (t: Timeline) => [...t.tracks.flatMap(track => track.clips.map(c => ({ id: c.id, at: c.timelineIn }))),
    ...t.markers.map(m => ({ id: m.id, at: m.time }))];
  const known = new Set(placed(base).map(item => item.id)), only = placed(onto).filter(item => !known.has(item.id));
  if (!only.length) return false;
  const map = makeTimeMap(base, next, fps);
  return only.some(({ at }) => { const to = map(at); return to === null || Math.abs(to - at) > REBASE_EPS; });
}

/** Clips not in `known`, by what each can be a piece of: a recording, or the colours or captions of one label. */
function piecesOf(clips: Clip[], known: ReadonlySet<string>) {
  // A long pass leaves hundreds of pieces per track. Serialize each once, not once per pair.
  const pieces = new Map<string, Clip[]>();
  for (const c of clips) {
    if (known.has(c.id)) continue;
    const key = stableStringify(c.kind === "media" ? [c.kind, c.mediaId] : [c.kind, c.label]);
    const same = pieces.get(key);
    if (same) same.push(c);
    else pieces.set(key, [c]);
  }
  return pieces;
}

// Ripple operations allocate new clip IDs. Restore the IDs of the historical
// right-hand pieces so later edits and notes can still address them.
function preserveSplitIds(result: Timeline, onto: Timeline, base: Timeline, next: Timeline) {
  const known = new Set(onto.tracks.flatMap(t => t.clips.map(c => c.id)));
  const original = new Set(base.tracks.flatMap(t => t.clips.map(c => c.id)));
  for (const track of result.tracks) {
    const fresh = piecesOf(next.tracks.find(t => t.id === track.id)?.clips ?? [], original);
    for (const [key, pieces] of piecesOf(track.clips, known)) {
      const saved = fresh.get(key) ?? [];
      const ids = pieces.map((c, i) => {
        // A piece of a recording is known by where it starts there, which on another clock works out a hair apart. A
        // colour's or a caption's has no footage: as many as were saved, they are in the same order.
        const matches = c.kind === "media" ? saved.filter(o => o.kind === "media" && Math.abs(sourceAt(o, o.timelineIn) - sourceAt(c, c.timelineIn)) <= REBASE_EPS)
          : pieces.length === saved.length ? [saved[i]!] : [];
        // The sound a crossfade copied from a clip this edit didn't split isn't a piece: it's named after that clip.
        if (!matches.length && known.has(c.id.replace(/_audio_*$/, ""))) return c.id;
        if (matches.length !== 1) conflict("split footage");
        return matches[0]!.id;
      });
      pieces.forEach((c, i) => { c.id = ids[i]!; });
    }
  }
  return result;
}

/**
 * A piece an edit split off a clip and set something on, as that is without the undone edit: `was` and `left` are the clip
 * over the piece's time, with the undone edit on it and without. What the later edit wrote on the piece stays, whatever the
 * undone one had given the clip. Of a place that is only the parts it changed, and a list it wrote with something of the
 * undone edit still in it can't be told apart.
 */
function mergePiece(was: Clip, piece: Clip, left: Clip): Clip {
  const [a, b, c] = [was, piece, left] as unknown as Array<Record<string, unknown>>;
  const holds = (key: string) => {
    const [given, wrote, own] = [a![key], b![key], c![key]];
    return Array.isArray(given) && Array.isArray(wrote) && given.some(item => wrote.some(w => equal(w, item)) && !(Array.isArray(own) && own.some(o => equal(o, item))));
  };
  const both = piece.kind === "caption" ? [] : Object.keys({ ...a, ...b }).filter(key => !equal(a![key], b![key]) && !equal(a![key], c![key]) && !holds(key));
  const merged = mergeFields(was, piece, { ...left, ...Object.fromEntries(both.map(key => [key, a![key]])) } as Clip, piece.id);
  if (merged.kind !== "media" || !both.includes("transform")) return merged;
  const [from, wrote, own] = [a!, b!, c!].map(clip => Transform.parse(clip.transform ?? {}) as Record<string, unknown>);
  return { ...merged, transform: Transform.parse(Object.fromEntries(Object.keys({ ...from, ...wrote, ...own }).map(key => [key, (equal(from![key], wrote![key]) ? own! : wrote!)[key]]))) };
}

/**
 * `next` with each piece it split off a clip as it would be split off that clip in `onto`. A piece has an id of its own, so
 * there is no clip to merge it with by id: it came back as it was saved, with what the undone edit had set on the clip,
 * while the clip itself lost it. The clip it came from is the one the split names, or else the one that played the piece's
 * footage there: a camera switch adds the rest of a clip as a new one, and a split can be saved without the new id.
 */
function piecesOnto(base: Timeline, next: Timeline, onto: Timeline, change: Change | null): Timeline {
  const before = clipsById(base), now = clipsById(onto), from = splitFrom(TimelineOp.array().safeParse(change?.ops).data ?? []);
  return { ...next, tracks: next.tracks.map(track => ({ ...track, clips: track.clips.map(piece => {
    if (before.has(piece.id)) return piece;
    const covers = (c: Clip) => c.timelineIn <= piece.timelineIn + REBASE_EPS && clipEnd(c) >= clipEnd(piece) - REBASE_EPS;
    const whole = before.get(from.get(piece.id) ?? "")?.clip ?? base.tracks.find(t => t.id === track.id)?.clips.find(c =>
      c.kind === "media" && piece.kind === "media" && c.mediaId === piece.mediaId && covers(c)
        && Math.abs(sourceAt(c, piece.timelineIn) - sourceAt(piece, piece.timelineIn)) <= REBASE_EPS);
    const left = whole && now.get(whole.id)?.clip;
    if (!whole || (left && equal(whole, left))) return piece;
    // Moved out of the clip's own time, or with the clip played another way now, it isn't that stretch of it any more.
    const plays = (c: Clip) => c.kind === "media" && [c.reverse, c.freezeFrame, c.speedKeyframes];
    if (!left || !covers(whole) || !equal(plays(whole), plays(left))) conflict(whole.id);
    const part = (clip: Clip) => settled({ ...clipOver(clip, { start: piece.timelineIn, end: clipEnd(piece) }), id: piece.id }, piece);
    return mergePiece(part(whole), piece, part(left));
  }) })) };
}

/** Move an actual recorded delta onto a cut without the edit being undone. `asWritten` holds its captions to the text it saved. */
export function replayHistoryEdit(base: Timeline, next: Timeline, onto: Timeline, change: Change | null, fps: number, original?: () => Timeline, asWritten = false): Timeline {
  const content = (t: Timeline) => ({ ...t, version: "", parent: null, createdAt: undefined });
  if (equal(content(base), content(onto))) return next;
  const moved = !equal(layout(base), layout(onto));
  const laterRipple = change?.ops?.some(o => o.op === "rippleDelete" || o.op === "rippleInsertGap");
  // A ripple must run on the restored footage, even if only its properties
  // changed. Copying its saved split clips would resurrect removed properties.
  let needsReplay = !!laterRipple;
  if (moved && (!equal(base.tracks, next.tracks) || !equal(base.markers, next.markers))) {
    const removed = changedSpots(base, onto, { fps }).map(s => s.before);
    const added = changedSpots(base, next, { fps }).map(s => s.before);
    // Separate additions/removals can be merged by stable ID if the surviving
    // clips retain their exact geometry. A ripple or trim needs source mapping.
    const positions = new Map(onto.tracks.flatMap(t => t.clips.map(c => [c.id, layoutClip(c)] as const)));
    const retimed = base.tracks.some(t => t.clips.some(c => positions.has(c.id) && !equal(layoutClip(c), positions.get(c.id))));
    needsReplay ||= retimed || !!rangesOverlapWithin(removed, added, 0) || markersPlaced(base, next);
  }
  needsReplay ||= leavesBehind(base, next, onto, fps);
  if (needsReplay) {
    const ops = TimelineOp.array().safeParse(change?.ops);
    if (!ops.success || !ops.data.length) conflict("the timing of this edit");
    // Only replay operations whose recorded effect we can reproduce exactly.
    const supported = ops.data.every(o => ["rippleDelete", "rippleInsertGap", "splitClip", "updateClip", "addMarker"].includes(o.op));
    if (!supported) conflict("the timing of this edit");
    // A pass applied with some of its calls skipped still holds every cut it staged, and its saved version only the
    // cuts that went in. Those are the ones replayed: the review's cuts without the skipped ones, last first.
    let applied = ops.data;
    const review = change?.restoredCuts?.length ? planCutReview(original?.() ?? base, next, [], change.ops) : null;
    if (review) {
      const skipped = new Set(change!.restoredCuts);
      applied = review.cuts.flatMap((cut, i) => skipped.has(i) ? [] : [{ op: "rippleDelete" as const, ...cut.removed }]).reverse();
      // Every call was skipped: the pass changed nothing.
      if (!applied.length) return onto;
    }
    let recorded = applied;
    if (original && change && (change.fromVersion !== base.version || change.approvedSpots)) {
      const proposedOn = original();
      const owners = change.approvedSpots && (change.spotAssignment?.fps === fps ? change.spotAssignment.owners :
        assignSpots(proposedOn, ops.data, change.ranges, fps));
      if (change.approvedSpots && !owners) conflict("the approved spots");
      const selected = new Set(change.approvedSpots);
      recorded = [];
      replayOps(proposedOn, applied, base, i => !owners || owners[i] === null || selected.has(owners[i]!), fps, recorded);
    }
    // Scarlet's crossfade on the joins goes back as it was made: the ops hold only the removals.
    const recordedFades = change?.appliedVersion && change.appliedJoinFades ? change.appliedJoinFades : change?.joinFades;
    const fades = recordedFades?.fades.length ? recordedFades : undefined;
    const cut = applyOps(base, recorded);
    const trial = preserveSplitIds(fades ? replayJoinFades(cut, fades.fades, fades.duration) : cut, base, base, next);
    // A ripple saved before a clip's edge and a cut's were read as meeting could leave a clip of no length after the cut,
    // under a new id. Nothing plays in one, so a saved version that holds one is still the edit recorded. One left
    // before the cut kept the clip's own id and gave the footage a new one: that version is still refused. Cuts also used
    // to leave an empty caption after one's last word, and to write a caption they cut into again from the words that time
    // it, over a correction. So an empty one doesn't count, and one with words is told by them unless it's held to its text.
    const played = (t: Timeline) => ({ ...content(t), tracks: t.tracks.map(track => ({ ...track, clips: track.clips
      .filter(c => clipEnd(c) - c.timelineIn > NO_LENGTH && !isBlankCaption(c))
      .map(c => !asWritten && c.kind === "caption" && c.words ? { ...c, text: "" } : c) })) });
    if (!equal(played(trial), played(next))) conflict("the recorded edit");
    if (recorded.some(o => o.op === "addMarker")) {
      const map = makeTimeMap(base, onto, fps);
      for (const op of recorded) if (op.op === "addMarker" && (map(op.marker.time) === null || (op.marker.end !== undefined && map(op.marker.end) === null))) conflict("the marker’s footage");
    }
    const placed: TimelineOp[] = [];
    const plan = planApply({ from: base, to: next, head: onto, ops: recorded, changeRanges: change!.ranges, fps }, undefined, placed);
    if (plan.kind === "conflict") throw new HistoryConflict(plan.reason);
    let replayed = plan.timeline;
    if (fades && plan.kind !== "fast-forward") {
      // The removals landed on another cut: each fade goes on the join its removal left there.
      replayed = replayJoinFades(replayed, followJoinFades(fades.fades, recorded, placed), fades.duration);
    }
    const ended = endPieces(preserveSplitIds(replayed, onto, base, next), onto, base, next, recorded, fps) ?? conflict("the footage beside this edit");
    return WritableTimeline.parse(withTimesOf(next, ended));
  }
  const merged = mergeFields(base, next, onto, "timeline", ["tracks", "markers", "version", "parent", "createdAt"]);
  merged.markers = [...mergeItems(base.markers, next.markers, onto.markers, (a, b, c) => mergeFields(a, b, c, a.id))].sort((a,b) => a.time - b.time);
  merged.tracks = mergeItems(base.tracks, piecesOnto(base, next, onto, change).tracks, onto.tracks, (a, b, c) => ({
    ...mergeFields(a, b, c, a.id, ["clips"]),
    clips: mergeItems(a.clips, b.clips, c.clips, (x, y, z) => mergeFields(x, y, z, x.id)),
  }));
  // A shot can come back where a later edit put something else.
  const were = new Map(base.tracks.flatMap(t => t.clips.map(c => [c.id, layoutClip(c)] as const)));
  const placed = new Set(next.tracks.flatMap(t => t.clips.filter(c => !equal(layoutClip(c), were.get(c.id))).map(c => c.id)));
  if (placedOver(placed, next, merged, fps)) conflict("the timing of this edit");
  return WritableTimeline.parse(merged);
}

/** A version without its empty captions. Nothing shows in one, and cuts used to leave them where a line stayed up to be read. */
function withoutBlankCaptions(t: Timeline): Timeline {
  return { ...t, tracks: t.tracks.map(track => ({ ...track, clips: track.clips.filter(c => !isBlankCaption(c)) })) };
}

/**
 * Cuts also used to write a caption they cut into again from the words that time it, over a correction. For the captions
 * a saved edit left that way without setting their text itself, the version it was made on and the one it goes onto, both
 * with those words as their text already. Nothing when there are none.
 */
function captionsAsSaid(base: Timeline, next: Timeline, onto: Timeline, change: Change | null): [Timeline, Timeline] | undefined {
  const said = (c: CaptionClip) => c.words?.map(w => w.text).join(" ");
  const captions = (t: Timeline) => t.tracks.flatMap(track => track.clips).filter((c): c is CaptionClip => c.kind === "caption");
  const left = new Set(captions(next).filter(c => c.text === said(c)).map(c => c.id));
  for (const op of TimelineOp.array().safeParse(change?.ops).data ?? []) if (op.op === "updateClip" && op.patch.text !== undefined) left.delete(op.clipId);
  const written = new Set(captions(base).filter(c => c.words?.length && c.text !== said(c) && left.has(c.id)).map(c => c.id));
  if (!written.size) return;
  const asSaid = (t: Timeline): Timeline => ({ ...t, tracks: t.tracks.map(track => ({ ...track, clips: track.clips
    .map(c => c.kind === "caption" && c.words?.length && written.has(c.id) ? { ...c, text: said(c)! } : c) })) });
  return [asSaid(base), asSaid(onto)];
}

/** Put a later edit onto the video without the edit being undone: replayed, or else merged by what it changed. */
function keepEdit(base: Timeline, next: Timeline, onto: Timeline, change: Change | null, fps: number, original?: () => Timeline): Timeline {
  const [from, to] = [withoutBlankCaptions(base), withoutBlankCaptions(next)];
  try {
    return withCopiedSound(from, to, replayHistoryEdit(from, to, onto, change, fps, original, true));
  } catch (e) {
    const merged = mergeSave(from, to, onto, fps, false);
    if (merged) return withCopiedSound(from, to, merged);
    const said = captionsAsSaid(base, next, onto, change);
    if (!said) throw e;
    return keepEdit(said[0], next, said[1], change, fps, original);
  }
}

/** Footage a rejected cut put back: where it plays again, and the versions that cut can have been made on. */
interface CutPutBack { start: number; end: number; madeOn: string[] }

/** What a change put back, going by the edits it rejected. A cut whose edges were dragged was first made by an earlier change. */
function cutsPutBack(rejected: Change | null, change: (id: string) => Change | null): CutPutBack[] {
  if (!rejected?.rejects || rejected.ops?.length) return [];
  return (rejected.timelineEdits ?? []).map(({ range, replaces }) => {
    const madeOn = new Set<string>(), seen = new Set<string>();
    for (let ref = replaces; ref && !seen.has(ref.changeId);) {
      seen.add(ref.changeId);
      const cut = change(ref.changeId);
      if (cut) madeOn.add(cut.appliedOnto ?? cut.fromVersion);
      ref = cut?.timelineEdits?.[ref.spot]?.replaces;
    }
    return { ...range, madeOn: [...madeOn] };
  });
}

/**
 * `base` and `onto` with the cuts rejected in `next` put back on both. A rejected cut has no operations to replay, only
 * where its footage plays again. That goes back with what else the cut took, from the version the cut was made on. For
 * `onto` it is that version without the undone edit: taken from `next`, it would have that edit on it. Nothing where a
 * cut wasn't put back this way.
 */
function withCutsBack(base: Timeline, next: Timeline, onto: Timeline, cuts: CutPutBack[], fps: number,
  read: (version: string) => { saved: Timeline; without: Timeline } | undefined): [Timeline, Timeline] | undefined {
  if (!cuts.length) return;
  const near = 1 / fps;
  const span = (a: Timeline, b: Timeline, from: number, to: number) => {
    const map = makeTimeMap(a, b, fps), start = map(from, "right"), end = map(to, "left");
    return start === null || end === null ? undefined : { start, end };
  };
  let saved = base, result = onto;
  // Last first, so the joins before each one are where they were.
  for (const { at, removed: { start, end } } of removedJoins(next, base, fps).reverse()) {
    const cut = cuts.find(c => Math.abs(c.start - start) <= near && Math.abs(c.end - end) <= near);
    const [made] = (cut?.madeOn ?? []).flatMap(version => {
      const on = read(version), footage = on && span(next, on.saved, start, end);
      return footage && Math.abs(footage.end - footage.start - (end - start)) <= near ? [{ ...on, footage }] : [];
    });
    const back = made && putBackCut(saved, at, end - start, fps, { timeline: made.saved, start: made.footage.start });
    const footage = back && span(made.saved, made.without, made.footage.start, made.footage.end);
    if (!footage) return;
    saved = back;
    const map = makeTimeMap(made.without, onto, fps), length = footage.end - footage.start;
    const left = map(footage.start, "left") ?? map(footage.end, "right"), right = map(footage.end, "right") ?? left;
    // Where the undone edit had made this cut itself, its footage is back already.
    if (left !== null && right !== null && Math.abs(right - left - length) <= near) continue;
    const kept = clipsById(back), had = clipsById(made.saved);
    // A shot the cut divided and the saved version still has in two stays in two: the saves after it name both.
    const again = left !== null && right !== null && Math.abs(right - left) <= near
      && putBackCut(result, left, length, fps, { timeline: made.without, start: footage.start }, id => kept.has(id) && !had.has(id));
    result = again || conflict("the footage put back");
  }
  return [withTimesOf(next, saved), withTimesOf(next, result)];
}

/**
 * The clips a kept edit took out that aren't on `onto` as they were saved, their time aside where the footage plays at
 * another, and those only `onto` has that it took footage from. What was saved can't bring either back.
 */
function takenBy(base: Timeline, next: Timeline, onto: Timeline, result: Timeline, fps: number): string[] {
  const had = clipsById(base), has = clipsById(next), there = clipsById(onto), left = clipsById(result);
  const gone = [...had].filter(([id]) => !has.has(id)), still = !gone.length || sameClock(base, onto, fps);
  const placed = (c: Clip) => still ? c : shiftClip(c, -c.timelineIn), length = (c?: Clip) => c ? clipEnd(c) - c.timelineIn : 0;
  return [
    ...gone.filter(([id, { clip }]) => {
      const is = there.get(id)?.clip;
      return !is || !equal(settled(placed(clip), placed(is)), placed(is));
    }),
    ...[...there].filter(([id, { clip }]) => !had.has(id) && length(clip) - length(left.get(id)?.clip) > REBASE_EPS),
  ].map(([id]) => id);
}

/**
 * The clips of `base` that a save took out with the footage they played, as a cut takes a shot whole. One that was taken off
 * while the video plays on there, as B-roll is, isn't one.
 */
function cutWhole(base: Timeline, next: Timeline, fps: number): string[] {
  const left = clipsById(next), gone = [...clipsById(base)].filter(([id]) => !left.has(id));
  if (!gone.length) return [];
  const main = mainFootage(base)?.id, alone = (t: Timeline) => ({ ...t, tracks: t.tracks.filter(track => track.id === main) });
  const map = makeTimeMap(alone(base), alone(next), fps);
  return gone.flatMap(([id, { clip }]) => map((clip.timelineIn + clipEnd(clip)) / 2) === null ? [id] : []);
}

/** A version, or an undo that is being worked out (`pending`), which has none yet. */
interface HistoryEntry extends VersionLink { description?: string; changeId: string | null; pending?: true }

export function planRevert(versions: HistoryEntry[], head: string, target: string, fps: number,
  timeline: (id: string) => Timeline, change: (id: string) => Change | null) {
  const { lineage, undone } = historyLineage(versions, head);
  const index = new Map(versions.map(v => [v.version, v]));
  const selected = index.get(target);
  if (!selected?.parent || !lineage.has(target)) throw new HistoryConflict("This version is outside the current branch’s edit history.");
  if (undone.has(target)) throw new HistoryConflict("This edit has already been undone on this branch.");
  if (head === target) return timeline(selected.parent);
  // Evaluate recorded reverts as operations on history. Replaying a revert as
  // an ordinary replacement would reintroduce an earlier edit on a second undo.
  const hypothetical: HistoryEntry = { version: "pending-revert", parent: head, revertsVersion: target, changeId: null, pending: true };
  const effective = historyLineage([...versions, hypothetical], hypothetical.version);
  index.set(hypothetical.version, hypothetical);
  return replayStanding(index, effective.lineage, effective.undone, fps, timeline, change) ?? timeline(head);
}

/**
 * The versions in `wanted` as they are without the edits undone on the way to `head`. One that no edit undone since is on
 * is left out, and so is one that comes after an edit that can't be kept without them.
 */
export function withoutUndone(versions: HistoryEntry[], head: string, wanted: Iterable<string>, fps: number,
  timeline: (id: string) => Timeline, change: (id: string) => Change | null, known?: Map<string, Timeline>): Map<string, Timeline> {
  const now = historyLineage(versions, head), found = new Map<string, Timeline>();
  const left = new Set([...new Set(wanted)].filter(version => undoneSince(versions, now, version).length));
  if (!left.size) return found;
  try {
    replayStanding(new Map(versions.map(v => [v.version, v])), now.lineage, now.undone, fps, timeline, change, (id, result) => {
      if (left.delete(id)) found.set(id, result);
      return left.size > 0;
    }, known);
  } catch (e) {
    if (!(e instanceof HistoryConflict)) throw e;
  }
  return found;
}

/**
 * The video with the edits of a branch that aren't in `undone`, each replayed onto it from the first that is, or nothing
 * where none is. `each` hears how it is after every version since, and stops there by answering false. `known` keeps what
 * each rejected cut was put back from: that is a replay of its own, which comes past the cuts rejected before it again.
 */
function replayStanding(index: Map<string, HistoryEntry>, lineage: Set<string>, undone: Set<string>, fps: number,
  timeline: (id: string) => Timeline, change: (id: string) => Change | null, each?: (id: string, result: Timeline) => boolean, known = new Map<string, Timeline>()): Timeline | undefined {
  const order = [...lineage].reverse(), first = order.findIndex(id => index.get(id)!.revertsVersion || undone.has(id));
  const since = first < 0 ? [] : order.slice(first);
  const editOf = (id: string) => { const { changeId } = index.get(id)!; return changeId ? change(changeId) : null; };
  const putBack = new Map(since.map(id => [id, cutsPutBack(editOf(id), change)]));
  // The versions those cuts were made on, each as it is without the undone edit.
  const madeOn = new Set([...putBack.values()].flat().flatMap(cut => cut.madeOn)), without = new Map<string, Timeline>();
  const read = (version: string) => lineage.has(version)
    ? { saved: timeline(version), without: without.get(version) ?? withoutBlankCaptions(timeline(version)) } : undefined;
  // The clips edits took footage from since that are another way without the undone one.
  const taken = new Set<string>();
  // Those they took out whole, each with the video just before without the undone edit: a cut rejected later can have put one back.
  const gone = new Map<string, Timeline>();
  // The shots that an edit undone later had out on the video at the time, and the version just before each time it took them.
  const out = new Map<string, { before: Timeline; shots: string[] }>();
  const undoneBy = (id: string): string => { const { revertsVersion } = index.get(id)!; return revertsVersion && index.has(revertsVersion) ? undoneBy(revertsVersion) : id; };
  let result: Timeline | undefined;
  for (const id of since) {
    const entry = index.get(id)!;
    if (!entry.parent) continue;
    if (entry.revertsVersion || undone.has(id)) {
      result ??= withoutBlankCaptions(timeline(entry.parent));
      const edit = undoneBy(id), back = out.get(edit);
      if (back) {
        // A shot it took out whole is back as it was: the edits since couldn't name it. What all those beside it were given
        // meanwhile is wanted on it too, where that can be told. One that another edit still had out wasn't beside it.
        // An earlier Scarlet gave it nothing, and it stays as the version it saved has it.
        out.delete(edit);
        const others = new Set([...out.values()].flatMap(({ shots }) => shots)), was = clipsById(back.before), saved = entry.pending ? undefined : clipsById(timeline(id));
        const given = back.shots.filter(shot => {
          const clip = shiftClip(was.get(shot)!.clip, -was.get(shot)!.clip.timelineIn), is = saved?.get(shot)?.clip;
          return !is || !equal(settled(shiftClip(is, -is.timelineIn), clip), clip);
        });
        result = followLooks(back.before, result, new Map(given.map(shot => [shot, back.before])), fps, others) ?? result;
      } else if (undone.has(edit)) {
        const before = timeline(entry.parent);
        out.set(edit, { before, shots: cutWhole(before, timeline(id), fps) });
      }
    } else if (result) {
      try {
        const edit = editOf(id), base = timeline(entry.parent), next = timeline(id), onto: Timeline = result;
        const keep = (from: Timeline, to: Timeline) => {
          if (taken.size && !edit?.ops?.length) {
            // Saved without its operations, an edit brings such a clip back as it was saved, with the undone edit on it again.
            // A restored version names no edit either, so what comes back with its footage isn't known.
            const was = clipsById(from), has = clipsById(next), restored = !edit?.timelineEdits?.length && removedJoins(next, base, fps).length > 0;
            const again = [...taken].find(clip => !was.has(clip) && (has.has(clip) || restored));
            if (again) conflict(again);
          }
          return keepEdit(from, next, to, edit, fps, edit ? () => timeline(edit.fromVersion) : undefined);
        };
        // Where an edit undone before the reject was on what the cut took, that went back without it.
        const cuts = putBack.get(id)!, back = withCutsBack(base, next, onto, cuts, fps, version => {
          const on = read(version), then = `${id} ${version}`;
          if (on && !known.has(then)) known.set(then, withoutUndone([...index.values()], entry.parent!, [version], fps, timeline, change, known).get(version) ?? on.saved);
          return on && { ...on, saved: known.get(then)! };
        });
        let saved = back?.[0] ?? base;
        try {
          result = keep(saved, back?.[1] ?? onto);
        } catch {
          // An earlier Scarlet put back a rejected cut's footage and nothing else the cut took, so the video it saved hasn't that.
          result = keep(saved = base, onto);
        }
        const had = clipsById(saved), has = clipsById(next);
        if (cuts.length) {
          // A shot that came back as it was saved has what the undone edit had set on the shots beside it.
          const returned = new Map([...has.keys()].filter(clip => !had.has(clip)).map(clip => [clip, gone.get(clip)]));
          for (const version of order.slice(0, first).reverse()) {
            const unknown = [...returned].filter(([, then]) => !then);
            if (!unknown.length) break;
            const then = timeline(version), on = clipsById(then);
            for (const [clip] of unknown) if (on.has(clip)) returned.set(clip, then);
          }
          result = followLooks(next, result, returned, fps) ?? conflict("the footage put back");
        }
        for (const clip of had.keys()) if (!has.has(clip)) gone.set(clip, onto);
        for (const clip of takenBy(base, next, onto, result, fps)) taken.add(clip);
      } catch (e) {
        throw new HistoryConflict(`Couldn’t keep “${entry.description ?? entry.version}” while undoing this edit: ${(e as Error).message}. The edit is unchanged.`);
      }
    }
    if (result && madeOn.has(id)) without.set(id, result);
    if (result && each && !each(id, result)) break;
  }
  return result;
}
