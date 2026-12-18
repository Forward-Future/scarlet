/** What cuts took out, by the moments of the recordings it played. */
import { clipEnd, makeTimeMap, mergeRanges, sourceAt, sourceToTimeline, straightenJoinFades, timelineDuration, unplayedRanges, type MediaClip, type TimeRange, type Timeline, type Track } from "@scarlet/timeline";

/** A stretch of a recording: what a join skips, or what a cut took out. */
export type Footage = { mediaId: string; start: number; end: number };
export type RemovedPiece = Footage & { clip: MediaPiece };
/** `track` is the id of the track that plays it. */
export type MediaPiece = MediaClip & { end: number; track: string };
/** Footage a save took out, in the clock of a version that plays it. */
export interface CutOut { version: string; removed: TimeRange }

const length = ({ start, end }: TimeRange) => end - start;

/** The footage each track plays, in order. */
export const piecesOf = (tracks: readonly Track[]): MediaPiece[][] => tracks.map(track => track.clips.flatMap((clip): MediaPiece[] => {
  if (clip.kind !== "media" || clip.enabled === false) return [];
  // A held frame shows one moment of its recording and plays none of it, however long it stands.
  return [{ ...clip, ...(clip.freezeFrame && { sourceOut: clip.sourceIn }), end: clipEnd(clip), track: track.id }];
}).sort((x, y) => x.timelineIn - y.timelineIn)).filter(track => track.length);

/** The footage a cut took out, on each track of the version it was cut from. */
export const takenOut = (tracks: MediaPiece[][], removed: TimeRange): RemovedPiece[][] => tracks.map(track => track.flatMap((piece): RemovedPiece[] => {
  const from = Math.max(piece.timelineIn, removed.start), to = Math.min(piece.end, removed.end);
  if (to - from <= 1e-6) return [];
  const a = sourceAt(piece, from), b = sourceAt(piece, to);
  return [{ mediaId: piece.mediaId, start: Math.min(a, b), end: Math.max(a, b), clip: piece }];
}));

/** Where a track plays a stretch of a recording, and which part of it. */
export const playedAt = (track: MediaPiece[], footage: Footage) => track.flatMap(piece => {
  if (footage.mediaId !== piece.mediaId) return [];
  const from = Math.max(piece.sourceIn, footage.start), to = Math.min(piece.sourceOut, footage.end);
  return to - from > 1e-6 ? [{ start: sourceToTimeline(piece, piece.reverse ? to : from), end: sourceToTimeline(piece, piece.reverse ? from : to), source: { start: from, end: to } }] : [];
});

/** Where in `near` a version joins what played either side of a stretch of `on` that it leaves out, and whether the two meet there. */
function joinLeftBy(gone: TimeRange, on: Timeline, after: Timeline, near: TimeRange, fps: number) {
  const edge = 0.5 / fps, map = makeTimeMap(on, after, fps);
  const left = gone.start <= edge ? 0 : map(gone.start, "left"), right = gone.end >= timelineDuration(on) - edge ? timelineDuration(after) : map(gone.end, "right");
  const at = [left, right].find((side): side is number => side !== null && side >= near.start && side <= near.end);
  return at === undefined ? undefined : { at, met: left !== null && right !== null && right - left <= 1 / fps };
}

/** Which of `took` `after` leaves out at a join in `near`. */
export const leftOutNear = (after: Timeline, near: TimeRange, took: readonly CutOut[], read: (version: string) => Timeline | undefined, fps: number) =>
  took.filter(({ version, removed }) => { const on = read(version); return !!on && !!joinLeftBy(removed, on, after, near, fps); });

/**
 * The longest stretch of what a cut's versions took out between them that `after` still leaves out at a join in `near`, in
 * the clock of the first of their versions that plays any of it. `met` asks that nothing is laid in there.
 */
export function versionsCut(after: Timeline, near: TimeRange, versions: readonly CutOut[], read: (version: string) => Timeline | undefined, fps: number, met: boolean): { at: number; cut: CutOut } | undefined {
  const known = versions.flatMap(cut => {
    const on = read(cut.version);
    return on ? [{ ...cut, on, tracks: piecesOf(straightenJoinFades(on, fps)) }] : [];
  });
  const footage = known.flatMap(({ tracks, removed }) => takenOut(tracks, removed).flat());
  for (const { version, removed, on, tracks } of known) {
    const out = unplayedRanges(on, after, fps).flatMap(gone => {
      const join = joinLeftBy(gone, on, after, near, fps);
      if (!join || (met && !join.met)) return [];
      const within = (ranges: TimeRange[]) => mergeRanges(ranges.map(({ start, end }) => ({ start: Math.max(start, gone.start), end: Math.min(end, gone.end) })).filter(range => length(range) > 1e-6), 1 / fps);
      // The track that had the most of it says which part of what is out there they took.
      const [parts = []] = tracks.map(track => within(footage.flatMap(piece => playedAt(track, piece)))).sort((a, b) => b.reduce((sum, part) => sum + length(part), 0) - a.reduce((sum, part) => sum + length(part), 0));
      return within([removed, ...parts]).map(range => ({ at: join.at, cut: { version, removed: range } }));
    }).sort((a, b) => length(b.cut.removed) - length(a.cut.removed))[0];
    if (out && length(out.cut.removed) > 0.5 / fps) return out;
  }
}
