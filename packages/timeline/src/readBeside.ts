import { Seconds } from "./schemaBase.js";
import { writtenAlike } from "./settled.js";
import { Timeline, type Clip } from "./timelineSchema.js";

/** Clips their own check changed nothing in, so one written the same comes out of it the same. */
const cameOutAsWritten = new WeakSet<Clip>();

/**
 * For each of `clips` as it was saved, what the check would give, where that is known from `prior`. A save leaves most
 * clips as they were, and a cut only moves the ones after it, so those need no more than their place checked. `twins`
 * gets what `prior` has written the same, but only once its own check had changed it.
 */
function known(prior: readonly Clip[] | undefined, clips: readonly unknown[], twins: Map<unknown, Clip>): (Clip | undefined)[] {
  const byId = new Map<unknown, Clip>(prior?.map(clip => [clip.id, clip]));
  return clips.map(clip => {
    const saved = clip as Clip | null, was = byId.get(saved?.id);
    // An old version can repeat an id. Each of its clips stands for one.
    if (!saved || !was || !byId.delete(saved.id)) return;
    const same = writtenAlike(was, saved);
    if (!cameOutAsWritten.has(was)) {
      if (same) twins.set(saved, was);
      return;
    }
    if (same) return was;
    if (!writtenAlike(was, { ...saved, timelineIn: was.timelineIn }) || !Seconds.safeParse(saved.timelineIn).success) return;
    cameOutAsWritten.add(saved);
    return saved;
  });
}

/**
 * `Timeline.parse(saved)`, for a reader that never changes what it gets: clips can be `prior`'s own. `prior` is the
 * version before, or any other of the project. `unchanged` says the check filled in and took out nothing.
 *
 * Checking every clip of every version was two thirds of the first read of a history. One of 117 versions and 41,000
 * clips took 391 ms of processor time to read, and takes 199 so (medians of seven, 2026-12-16).
 */
export function readBeside(saved: unknown, prior: Timeline | undefined): { timeline: Timeline; unchanged: boolean } {
  const tracks = (saved as { tracks?: unknown } | null)?.tracks;
  if (!Array.isArray(tracks)) return { timeline: Timeline.parse(saved), unchanged: false };
  const before = new Map(prior?.tracks.map(track => [track.id, track.clips]));
  const found: ((Clip | undefined)[] | undefined)[] = [], twins = new Map<unknown, Clip>();
  const left = { ...saved as object, tracks: tracks.map((track: Record<string, unknown> | null) => {
    const clips = track?.clips;
    if (!Array.isArray(clips)) { found.push(undefined); return track; }
    const here = known(before.get(track!.id as string), clips, twins);
    found.push(here);
    return { ...track, clips: clips.filter((_, i) => !here[i]) };
  }) };
  const read = Timeline.safeParse(left);
  // Say what is wrong by its place in the whole.
  if (!read.success) return { timeline: Timeline.parse(saved), unchanged: false };
  const timeline = read.data, unchanged = writtenAlike(timeline, left);
  timeline.tracks.forEach((track, i) => {
    const here = found[i], written = left.tracks[i]!.clips as unknown[], fresh = track.clips;
    if (!here) return;
    fresh.forEach((clip, n) => {
      if (!unchanged && !writtenAlike(clip, written[n])) return;
      cameOutAsWritten.add(clip);
      const twin = twins.get(written[n]);
      if (twin) cameOutAsWritten.add(twin);
    });
    let next = 0;
    track.clips = here.map(clip => clip ?? fresh[next++]!);
  });
  return { timeline, unchanged };
}
