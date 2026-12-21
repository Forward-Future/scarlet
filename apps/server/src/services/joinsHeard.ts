import { clipEnd, type MediaClip, type Timeline } from "@scarlet/timeline";

/**
 * A join by what meets there: the recording and second where the sound before it stops, and where the sound after it
 * starts. It is the same join on every version that still plays it, wherever it has moved on the timeline, and a later
 * cut makes a new one. A crossfade centred on a join plays a little more of each side: `faded` seconds of each, and the
 * join is still where the two met before it, at the middle of their overlap.
 */
export interface Join { out: { mediaId: string; source: number }; in: { mediaId: string; source: number }; faded: number }

export function joinOf(out: Pick<MediaClip, "mediaId" | "sourceIn" | "sourceOut" | "timelineIn" | "speed">, inn: Pick<MediaClip, "mediaId" | "sourceIn" | "timelineIn" | "speed">): Join {
  const speed = out.speed ?? 1, faded = Math.max(0, out.timelineIn + (out.sourceOut - out.sourceIn) / speed - inn.timelineIn) / 2;
  return { out: { mediaId: out.mediaId, source: out.sourceOut - faded * speed }, in: { mediaId: inn.mediaId, source: inn.sourceIn + faded * (inn.speed ?? 1) }, faded };
}

/** Times are written to the millisecond, so the two ends of an overlap can each be one off. */
const SAME_EDGE = 0.005;
/** The most a crossfade can add to each side and play nothing new to hear: about a frame and a half, under any sound that can be made out. */
const FADED_UNHEARD = 0.05;

/**
 * Whether a listen to one of these heard the other. Softening every join of a cut moved each edge by a frame, and 105 of
 * its 122 joins, just heard, were asked to be heard again: eight more minutes of listening (2026-12-19).
 */
export function sameJoin(a: Join, b: Join): boolean {
  return a.out.mediaId === b.out.mediaId && a.in.mediaId === b.in.mediaId && Math.abs(a.out.source - b.out.source) <= SAME_EDGE &&
    Math.abs(a.in.source - b.in.source) <= SAME_EDGE && Math.abs(a.faded - b.faded) <= FADED_UNHEARD;
}

/** Seconds of sound a listen must hold on each side of a join for that join to count as heard. */
export const HEARD_AROUND = 0.4;

/** A crossfade overlaps two clips by a few frames; clips further apart than this don't meet at a join. */
const MEETS_WITHIN = 1;

/** Every join a version plays between two clips of one track: where it is, in timeline seconds, and what meets there. */
export function versionJoins(tl: Timeline): Array<{ at: number; join: Join }> {
  const joins: Array<{ at: number; join: Join }> = [];
  for (const track of tl.tracks) {
    const clips = track.clips.filter((c): c is MediaClip => c.kind === "media").sort((a, b) => a.timelineIn - b.timelineIn);
    for (let i = 1; i < clips.length; i++) {
      const a = clips[i - 1]!, b = clips[i]!;
      const end = clipEnd(a);
      if (Math.abs(end - b.timelineIn) > MEETS_WITHIN) continue;
      joins.push({ at: end > b.timelineIn ? (end + b.timelineIn) / 2 : b.timelineIn, join: joinOf(a, b) });
    }
  }
  return joins;
}

/** A stretch of the edit a run heard as the viewer will, on the version it heard. */
export interface HeardStretch { version: string; from: number; to: number }

/** Whether the stretches heard a join: a stretch that held it with sound either side, on the version that stretch played. */
export function heardJoins(stretches: readonly HeardStretch[], read: (version: string) => Timeline | undefined): (join: Join) => boolean {
  const heard: Join[] = [];
  const byVersion = new Map<string, Array<{ at: number; join: Join }>>();
  for (const s of stretches) {
    let joins = byVersion.get(s.version);
    if (!joins) {
      const tl = read(s.version);
      byVersion.set(s.version, joins = tl ? versionJoins(tl) : []);
    }
    for (const j of joins) if (j.at >= s.from + HEARD_AROUND && j.at <= s.to - HEARD_AROUND) heard.push(j.join);
  }
  return join => heard.some(h => sameJoin(h, join));
}

/**
 * Passages to hear the joins left at, in timeline seconds: each up to `most` seconds and holding as many of the joins
 * as fit with a second and a half either side, in time order.
 */
export function listenWindows(at: readonly number[], most: number, duration: number): Array<{ from: number; to: number; joins: number }> {
  const margin = Math.min(1.5, most / 4);
  const sorted = [...at].sort((a, b) => a - b);
  const windows: Array<{ from: number; to: number; joins: number }> = [];
  let i = 0;
  while (i < sorted.length) {
    const from = Math.max(0, sorted[i]! - margin);
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1]! + margin <= from + most) j++;
    const to = Math.min(duration, sorted[j]! + margin, from + most);
    windows.push({ from: +from.toFixed(2), to: +to.toFixed(2), joins: j - i + 1 });
    i = j + 1;
  }
  return windows;
}
