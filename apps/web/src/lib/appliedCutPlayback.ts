import { changeRemovals, type EditRef } from "@scarlet/shared";
import { clipEnd, firstIndex, intervalCandidates, makeTimeMap, removedJoins, replacedStretches, timelineDuration, type Change, type Timeline, type TimeRange } from "@scarlet/timeline";
import { cutAuditionClock } from "./cutAudition";
import { joinClock, type JoinClock } from "./joinClock";
import type { Audition } from "./player";

interface AppliedCutSource { version: string; removed?: TimeRange[] }
const sources = new WeakMap<Change, AppliedCutSource>();

/** A revised row keeps its original identity. Its latest saved change owns the current Before and After. */
export function cutChange(edit: EditRef & { previous: EditRef[] }, changes: readonly Change[]) {
  return changes.find(change => change.id === edit.changeId) ?? changes.find(change => edit.previous.some(ref => ref.changeId === change.id));
}

/** Prefer the version the editor applied. An older rebased pass can still name the original proposal in its steps. */
export function appliedCutSource(change: Change) {
  let source = sources.get(change);
  if (!source) {
    const saved = changeRemovals(change);
    const version = change.appliedVersion ?? change.toVersion;
    source = { version, removed: saved?.version === version ? saved.removed : undefined };
    sources.set(change, source);
  }
  return source;
}

const edgesOf = (timeline: Timeline) => [...new Set([0, timelineDuration(timeline), ...timeline.tracks.flatMap(track =>
  track.clips.flatMap(clip => clip.kind === "media" ? [clip.timelineIn, clipEnd(clip)] : []))])].sort((a, b) => a - b);

function compareVersions(before: Timeline, after: Timeline, fps: number) {
  const duration = timelineDuration(before);
  const mediaDuration = timelineDuration(after);
  const allOmissions = removedJoins(before, after, fps);
  const edge = 1.5 / fps;
  // A reorder jump elsewhere in the video can span across footage that still plays in `after`, wrapping
  // narrower real cuts at different `after` times. Drop those wrapper spans from the shared deletion map.
  const cleanOmissions = allOmissions.filter(j => !allOmissions.some(other => other !== j
    && other.removed.start >= j.removed.start - edge && other.removed.end <= j.removed.end + edge
    && (other.removed.end - other.removed.start) < (j.removed.end - j.removed.start) - edge
    && Math.abs(other.at - j.at) > edge));
  const removed = cleanOmissions.map(join => join.removed);
  const collapsed = joinClock(removed, duration);
  const toAfter = makeTimeMap(before, after, fps);
  const toBefore = makeTimeMap(after, before, fps);
  const byAll = intervalCandidates(cleanOmissions, join => join.removed.start, join => join.removed.end);
  const cleanJoins = cleanOmissions.map(j => j.at);
  // A mixed save may restore unrelated footage as well as making this cut. Use actual source placement
  // outside deletions; a seek into a deletion lands on its real join in the applied version.
  let replacements: ReturnType<typeof replacedStretches> | undefined;
  const getReplacements = () => replacements ??= replacedStretches(before, after, fps);
  const interpolate = (time: number, from: "before" | "after", to: "before" | "after") => {
    const r = getReplacements().find(r => time >= r[from].start && time < r[from].end);
    if (r) return r[to].start + (time - r[from].start) / (r[from].end - r[from].start) * (r[to].end - r[to].start);
  };
  return { after, fps, duration, allOmissions, cleanOmissions, removed, collapsed, byAll, cleanJoins, toBefore, toAfter,
    getReplacements, interpolate, mediaDuration, viewEdges: edgesOf(before), mediaEdges: edgesOf(after) };
}
const comparisons = new WeakMap<Timeline, ReturnType<typeof compareVersions>>();

/** Check both versions' clip boundaries throughout the listen. An insert, reorder or speed change inside it
 * must not masquerade as the selected join just because the two ends line up. */
export function appliedCutClock(before: Timeline, after: Timeline, saved: TimeRange[] | undefined, fps: number, cut: TimeRange, listen: Audition) {
  if (saved) {
    const clock = cutAuditionClock(before, after, saved, fps, cut, listen);
    if (clock) return clock;
  }
  let pair = comparisons.get(before);
  if (!pair || pair.after !== after || pair.fps !== fps) {
    pair = compareVersions(before, after, fps);
    comparisons.set(before, pair);
  }
  const { duration, allOmissions, cleanOmissions, removed, collapsed, byAll, cleanJoins, toAfter, toBefore, interpolate,
    viewEdges, mediaEdges, mediaDuration } = pair;
  const tolerance = 0.5 / fps, same = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const edge = 1.5 / fps;
  const covers = (outer: TimeRange, inner: TimeRange) => outer.start <= inner.start + edge && outer.end >= inner.end - edge;
  const heard = listen.skips.filter(r => r.removed);
  // Locate the audition's stretch in `after` so a distant reorder jump elsewhere in the video cannot shadow
  // this cut's real local joins. Also ignore neighboring cuts that only graze listen.start/end within `edge`.
  // A listen that starts or ends inside footage another cut took out is at that cut's join: a graphic running on
  // through it reads as playing somewhere else.
  const joinAround = (t: number, beside: (r: TimeRange) => boolean) =>
    byAll(t).find(j => j.removed.start < t - tolerance && j.removed.end > t + tolerance && beside(j.removed))?.at;
  const probeStart = joinAround(listen.start, r => r.end <= cut.start + edge) ?? toAfter(listen.start, "right") ?? toAfter(listen.start, "left");
  const probeEnd = joinAround(listen.end, r => r.start >= cut.end - edge) ?? toAfter(listen.end, "left") ?? toAfter(listen.end, "right");
  const cutJoin = cut.start <= tolerance ? 0
    : cut.end >= duration - tolerance ? mediaDuration
    : toAfter(cut.start, "left") ?? toAfter(cut.end, "right");
  const mediaMin = probeStart ?? (cutJoin !== null ? Math.max(0, cutJoin - (cut.start - listen.start)) : 0);
  const mediaMax = probeEnd ?? (cutJoin !== null ? Math.min(mediaDuration, cutJoin + (listen.end - cut.end)) : mediaDuration);
  // Use the same removals for the listen and for playing on. A cut that wraps a later join
  // can contain footage reused as a demo. Treating it as locally removed would seek back to
  // this cut each time the demo plays. Let After use the current video's own clock instead.
  const localOmissions = cleanOmissions.filter(j =>
    j.at >= mediaMin - edge && j.at <= mediaMax + edge
    && j.removed.end > listen.start && j.removed.start < listen.end
    && (covers(j.removed, cut) || (Math.min(j.removed.end, listen.end) - Math.max(j.removed.start, listen.start) > tolerance))
  );
  const present = localOmissions.map(join => join.removed);
  // The edit must close every gap the listen requests without swallowing any additional retained footage. A later cut
  // that meets this one can take out a frame more at their shared edge as the two are joined: that frame is gone from
  // the video now, so it still matches. Without the frame, After fell back to the version before every later edit,
  // and played a picture the video no longer has.
  if (!present.some(r => covers(r, cut)) || !heard.every(s => present.some(r => covers(r, s))) ||
      !present.every(r => heard.some(s => covers(s, { start: Math.max(r.start, listen.start), end: Math.min(r.end, listen.end) })))) return;
  const localCollapsed = joinClock(present, duration);
  const byLocal = intervalCandidates(localOmissions, j => j.removed.start, j => j.removed.end);
  const localJoins = localOmissions.map(j => j.at);
  const clock: JoinClock = {
    duration,
    removed,
    toMedia(time) {
      const localDel = byLocal(time).find(j => time < j.removed.end);
      if (localDel) return localDel.at;
      const mapped = toAfter(time, "right") ?? toAfter(time, "left") ?? interpolate(time, "before", "after");
      if (mapped !== null && mapped !== undefined) return mapped;
      const otherDel = byAll(time).filter(j => time < j.removed.end)
        .sort((a, b) => (a.removed.end - a.removed.start) - (b.removed.end - b.removed.start))[0];
      if (otherDel) return otherDel.at;
      const edgeDel = byLocal(time).find(j => time <= j.removed.end + 1e-6)
        ?? byAll(time).find(j => time <= j.removed.end + 1e-6);
      if (edgeDel) return edgeDel.at;
      return Math.min(mediaDuration, collapsed.toMedia(time));
    },
    toView(time) {
      const localIndex = firstIndex(localJoins, join => join >= time - 1e-6);
      if (localIndex < localJoins.length && Math.abs(localJoins[localIndex]! - time) <= 1e-6) return localOmissions[localIndex]!.removed.end;
      const cleanIndex = firstIndex(cleanJoins, join => join >= time - 1e-6);
      if (cleanIndex < cleanJoins.length && Math.abs(cleanJoins[cleanIndex]! - time) <= 1e-6) return cleanOmissions[cleanIndex]!.removed.end;
      return toBefore(time, "right") ?? toBefore(time, "left") ?? interpolate(time, "after", "before") ?? Math.min(duration, collapsed.toView(time));
    },
  };
  const verify = (replaced: ReturnType<typeof replacedStretches>): JoinClock | undefined => {
    // A new take between the same two neighbours can run longer or shorter than the old one. Its picture
    // plays from the current file while the earlier ruler traverses the old take proportionally.
    const expected = (t: number) => replaced.reduce((media, r) => {
      const span = r.before.end - r.before.start;
      const elapsed = Math.min(span, Math.max(0, t - r.before.start));
      return media + elapsed * ((r.after.end - r.after.start) / span - 1);
    }, localCollapsed.toMedia(t));
    const start = clock.toMedia(listen.start), end = clock.toMedia(listen.end);
    const offset = start - expected(listen.start);
    if (start < 0 || end > mediaDuration + tolerance || !same(end, expected(listen.end) + offset)) return;
    // The mapping is linear between media boundaries. Probe each kept interval and both sides of its seams.
    const points = new Set([listen.start, listen.end, ...replaced.flatMap(r => [Math.max(listen.start, r.before.start), Math.min(listen.end, r.before.end)]), ...present.flatMap(r =>
      [Math.max(listen.start, r.start), Math.min(listen.end, r.end)])]);
    function addEdges(edges: number[], from: number, to: number, viewTime: (t: number) => number) {
      for (let i = firstIndex(edges, edge => edge > from); i < edges.length && edges[i]! < to; i++) {
        const t = viewTime(edges[i]!);
        if (t > listen.start && t < listen.end) points.add(t);
      }
    }
    addEdges(viewEdges, listen.start, listen.end, t => t);
    addEdges(mediaEdges, start, end, t => replaced.length ? clock.toView(t) : localCollapsed.toView(t - offset));
    const startTrim = allOmissions.find(j => j.at >= mediaMin - edge && j.at <= mediaMax + edge
      && j.removed.start <= listen.start + 1e-6 && j.removed.end > listen.start && j.removed.end <= listen.start + tolerance)?.removed.end;
    const endTrim = allOmissions.find(j => j.at >= mediaMin - edge && j.at <= mediaMax + edge
      && j.removed.end >= listen.end - 1e-6 && j.removed.start < listen.end && j.removed.start >= listen.end - tolerance)?.removed.start;
    const sorted = [...points].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1]!, b = sorted[i]!;
      // Floating-point drift, crossfade seams, and cuts saved a few milliseconds off the frame grid can place a duplicate
      // edge right beside a cut seam; probing inside less than half a frame hits the wrong side.
      if (b - a <= tolerance) continue;
      const inset = Math.min((b - a) / 4, tolerance / 4);
      for (const [t, side] of [[a + inset, "right"], [b - inset, "left"]] as const) {
        if (present.some(r => t >= r.start && t < r.end)) continue;
        if ((startTrim !== undefined && t < startTrim) || (endTrim !== undefined && t >= endTrim)) continue;
        const media = expected(t) + offset;
        const actual = toAfter(t, side) ?? toAfter(t) ?? (replaced.length ? interpolate(t, "before", "after") : null);
        const back = toBefore(media, side) ?? toBefore(media) ?? (replaced.length ? interpolate(media, "after", "before") : null);
        if (actual == null || back == null || !same(actual, media) || !same(back, t)) return;
      }
    }
    return clock;
  };
  const plain = verify([]);
  if (plain) return plain;
  const nearby = pair.getReplacements().filter(r => r.before.end > listen.start && r.before.start < listen.end);
  if (nearby.length) return verify(nearby);
}
