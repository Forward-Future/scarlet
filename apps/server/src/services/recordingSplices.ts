import { clipEnd, sourceAt, type MediaClip, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";

const MAX_JOINS = 16;
const seconds = (n: number) => +n.toFixed(3);

type Splice = { at: number; mediaId: string; fromSource: number; toSource: number };

/** Adjacent pieces of one insert may skip or repeat source footage without changing the picture's layout. */
export function recordingSplices(head: Timeline, project: Project, scope: TimeRange[], baseIds: Set<string>) {
  if (!scope.length) return;
  const { fps } = project.settings;
  const frame = (t: number) => Math.round(t * fps);
  const recordings = new Map(project.media.filter(m => m.kind === "video" && !baseIds.has(m.id)).map(m => [m.id, m.fps ?? fps]));
  const joins: Splice[] = [];
  for (const track of head.tracks.filter(t => t.kind === "video" && !t.hidden).slice(1)) {
    // Track order is stacking order, not necessarily chronological. Match ends on the same layer and recording.
    const clips = track.clips.filter((c): c is MediaClip =>
      c.kind === "media" && c.enabled && c.opacity > 0 && recordings.has(c.mediaId));
    const key = (c: MediaClip, f: number) => `${c.pictureLayer ?? 0}:${f}:${c.mediaId}`;
    const ends = new Map<string, number>();
    for (const c of clips) {
      const end = clipEnd(c);
      if (frame(end) > frame(c.timelineIn)) ends.set(key(c, frame(end)), sourceAt(c, end));
    }
    for (const c of clips) {
      const at = c.timelineIn, fromSource = ends.get(key(c, frame(at)));
      if (fromSource === undefined || frame(clipEnd(c)) <= frame(at)) continue;
      if (!scope.some(r => r.start < at && at < r.end)) continue;
      const toSource = sourceAt(c, at);
      // A split that continues from the same source position needs no extra review context.
      if (!Math.round(Math.abs(toSource - fromSource) * recordings.get(c.mediaId)!)) continue;
      joins.push({ at: seconds(at), mediaId: c.mediaId, fromSource: seconds(fromSource), toSource: seconds(toSource) });
    }
  }
  if (!joins.length) return;
  joins.sort((a, b) => a.at - b.at);
  return { total: joins.length, joins: joins.length <= MAX_JOINS ? joins : Array.from({ length: MAX_JOINS },
    (_, i) => joins[Math.round(i * (joins.length - 1) / (MAX_JOINS - 1))]!) };
}
