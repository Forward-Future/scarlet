import { clipEnd, type MediaClip, type Timeline } from "@scarlet/timeline";

/**
 * A join by what meets there: the recording and second where the sound before it stops, and where the sound after it
 * starts. It names the same join on every version that still plays it, wherever it has moved on the timeline, and a
 * new join made by a later cut has a new name.
 */
export function joinKey(out: Pick<MediaClip, "mediaId" | "sourceOut">, inn: Pick<MediaClip, "mediaId" | "sourceIn">) {
  return `${out.mediaId}@${out.sourceOut.toFixed(2)}>${inn.mediaId}@${inn.sourceIn.toFixed(2)}`;
}

/** Seconds of sound a listen must hold on each side of a join for that join to count as heard. */
export const HEARD_AROUND = 0.4;

/** A crossfade overlaps two clips by a few frames; clips further apart than this don't meet at a join. */
const MEETS_WITHIN = 1;

/** Every join a version plays between two clips of one track: where it is, in timeline seconds, and what meets there. */
export function versionJoins(tl: Timeline): Array<{ at: number; key: string }> {
  const joins: Array<{ at: number; key: string }> = [];
  for (const track of tl.tracks) {
    const clips = track.clips.filter((c): c is MediaClip => c.kind === "media").sort((a, b) => a.timelineIn - b.timelineIn);
    for (let i = 1; i < clips.length; i++) {
      const a = clips[i - 1]!, b = clips[i]!;
      const end = clipEnd(a);
      if (Math.abs(end - b.timelineIn) > MEETS_WITHIN) continue;
      joins.push({ at: end > b.timelineIn ? (end + b.timelineIn) / 2 : b.timelineIn, key: joinKey(a, b) });
    }
  }
  return joins;
}

/** A stretch of the edit a run heard as the viewer will, on the version it heard. */
export interface HeardStretch { version: string; from: number; to: number }

/** The joins the stretches heard: each one a stretch held with sound either side, on the version that stretch played. */
export function heardJoinKeys(stretches: readonly HeardStretch[], read: (version: string) => Timeline | undefined): Set<string> {
  const heard = new Set<string>();
  const byVersion = new Map<string, Array<{ at: number; key: string }>>();
  for (const s of stretches) {
    let joins = byVersion.get(s.version);
    if (!joins) {
      const tl = read(s.version);
      byVersion.set(s.version, joins = tl ? versionJoins(tl) : []);
    }
    for (const j of joins) if (j.at >= s.from + HEARD_AROUND && j.at <= s.to - HEARD_AROUND) heard.add(j.key);
  }
  return heard;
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
