import type { Clip, Timeline, Track } from "./timelineSchema.js";

/** How many readings one value keeps before it starts over. */
const READINGS_KEEP = 1024;
const settled = new WeakMap<object, Map<unknown, unknown>>();

/**
 * Say that nothing changes `value` from here on. A stored version is one such value: the edits list, a prompt and a
 * check each read the project's history after every save, and most of what they worked out was what the last read had.
 * What `reading` works out from a settled value is kept for as long as the value is.
 */
export function settle<T extends object>(value: T): T {
  if (!settled.has(value)) settled.set(value, new Map());
  return value;
}

/** Whether `value` was settled. */
export const isSettled = (value: object | undefined): boolean => !!value && settled.has(value);

/** `work()`, done once for a settled value and each `key`. The result is shared: read it, never change it. */
export function reading<T>(value: object, key: unknown, work: () => T): T {
  const known = settled.get(value);
  if (!known) return work();
  if (known.has(key)) return known.get(key) as T;
  const result = work();
  if (known.size >= READINGS_KEEP) known.clear();
  known.set(key, result);
  return result;
}

/**
 * What one save did to the version it was made from, which is the same whenever it is read. Settled versions keep it, for
 * that pair alone: against the working cut, which changes with every save, each would keep one more reading a save.
 */
export function readingBetween<T>(before: Timeline, after: Timeline, name: string, work: () => T): T {
  if (!isSettled(before) || !isSettled(after)) return work();
  if (after.parent === before.version) return reading(after, `${name} since ${before.version}`, work);
  if (before.parent === after.version) return reading(before, `${name} until ${after.version}`, work);
  return work();
}

/** At most this many clips' worth of indexes are kept, whichever versions they are of. */
const INDEXED_CLIPS = 32_768;
const indexes = new Map<string, { of: Timeline; clips: number; index: unknown }>();
let indexed = 0;

/**
 * An index of a settled version, as large as the clips in it, so only the ones last used are kept. A history reads
 * every one of its versions against the working cut, and that one's index then serves them all.
 */
export function indexOf<T>(of: Timeline, name: string, build: () => T): T {
  if (!isSettled(of)) return build();
  const key = `${of.projectId} ${of.version} ${name}`;
  const known = indexes.get(key);
  if (known?.of === of) {
    indexes.delete(key);
    indexes.set(key, known);
    return known.index as T;
  }
  const index = build();
  const clips = of.tracks.reduce((n, track) => n + track.clips.length, 1);
  indexed += clips - (known?.clips ?? 0);
  indexes.delete(key);
  indexes.set(key, { of, clips, index });
  for (const [oldest, entry] of indexes) {
    if (indexed <= INDEXED_CLIPS || oldest === key) break;
    indexes.delete(oldest);
    indexed -= entry.clips;
  }
  return index;
}

/** Whether two parsed values are written alike, down to the order of their keys. */
export function writtenAlike(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const keys = Object.keys(x), others = Object.keys(y);
  return keys.length === others.length && keys.every((key, i) => key === others[i] && writtenAlike(x[key], y[key]));
}

/**
 * `next` with each clip, and each whole track, that is written as in `prior` taken from there, and how many clips are
 * its own. Most of a video is the same from one version to the next, so a history holds each clip once, and comparing
 * two versions of it passes over what they share. The lists of tracks and markers stay `next`'s own: a version that
 * plays what another does is still another version.
 */
export function shareUnchanged(prior: Timeline | undefined, next: Timeline): { timeline: Timeline; own: number } {
  let own = 0;
  const priorTracks = new Map(prior?.tracks.map(track => [track.id, track]));
  const tracks = next.tracks.map((track): Track => {
    const was = priorTracks.get(track.id);
    const clips = new Map<string, Clip>(was?.clips.map(clip => [clip.id, clip]));
    let same = track.clips.length === was?.clips.length;
    const shared = track.clips.map((clip, i) => {
      const old = clips.get(clip.id);
      // An old version can repeat an id. Each of its clips stands for one.
      if (!old || !clips.delete(clip.id) || !writtenAlike(old, clip)) {
        own++;
        same = false;
        return clip;
      }
      if (old !== was!.clips[i]) same = false;
      return old;
    });
    return same && writtenAlike({ ...was, clips: undefined }, { ...track, clips: undefined }) ? was! : { ...track, clips: shared };
  });
  return { timeline: { ...next, tracks }, own };
}
