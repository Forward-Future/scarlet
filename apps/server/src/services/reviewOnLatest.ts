import { effectKind, isAudibleClip } from "@scarlet/render";
import { contentHash, cutsLineUp, historyLineage, laidByUndone, mainFootage, putBackPassages, reviewCopy, stableStringify, stillLeftOut, type Effect, type ReviewMedia, type Timeline, type Track } from "@scarlet/timeline";
import { finishReview, matchesEdit, type EditRef, type ThreadEdit } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";
import { storeVersion } from "./timeline.js";

/** Each earlier version as it reads on a latest one, by project, version and latest version: null where it can't. */
const copies = new Map<string, string | null>();
const COPIES_KEEP = 4_000;
const LAID = "Footage left out, for review, on the latest version";

/** What the video after a save, with only the footage its cuts took out back, is saved as (`leftOutOf`). */
export const LEFT_OUT_FOR_REVIEW = "Footage left out, for review";
/** The version such a save was made on, which has what lay over that footage. */
function savedOn(ctx: Ctx, projectId: string, version: string, read: ReadVersion) {
  const saved = ctx.repos.versions.get(projectId, version);
  return saved?.description === LEFT_OUT_FOR_REVIEW && saved.parent ? read(saved.parent) : undefined;
}

type ReadVersion = (version: string) => Timeline | undefined;

/**
 * The versions the cuts' footage is read from, each without what the edits undone since had laid over the video there and
 * `head` hasn't got again: rejecting a cut doesn't put that back with it, so its Before doesn't show it.
 */
function withoutUndoneClips(ctx: Ctx, projectId: string, head: Timeline, read: ReadVersion): ReadVersion {
  let links: ReturnType<Ctx["repos"]["versions"]["links"]> | undefined, now: ReturnType<typeof historyLineage> | undefined;
  const made = new Map<string, Timeline | undefined>(), on = new Set(head.tracks.flatMap(t => t.clips.map(c => c.id)));
  const without = (version: string) => {
    const timeline = read(version);
    const laid = laidByUndone(links ??= ctx.repos.versions.links(projectId), now ??= historyLineage(links, head.version!), version, id => ctx.repos.changes.get(id));
    if (!timeline || ![...laid].some(id => !on.has(id))) return timeline;
    const main = mainFootage(timeline)?.id;
    return { ...timeline, tracks: timeline.tracks.map(t => t.id === main ? t : { ...t, clips: t.clips.filter(c => !laid.has(c.id) || on.has(c.id)) }) };
  };
  return version => {
    if (!made.has(version)) made.set(version, without(version));
    return made.get(version);
  };
}

/**
 * The version a cut's review plays and shows is the latest video with the cut's footage put back, not the video as it
 * was when the cut was made: a screen and camera inset, a punch-in or a caption laid in since shows around it too
 * (2026-11-30). Its clock is the earlier version's, so where the cut is on it doesn't change. Where `base`'s clock
 * can't be rebuilt from `head` (for example a later passage moved or was retimed), `base` keeps its clips and clock
 * while taking `head`'s latest master and track sound effects so switching between Before and After doesn't jump in volume.
 */
export function reviewOnLatest(...args: Parameters<typeof reviewOnLatestSteps>): ThreadEdit[] {
  return finishReview(reviewOnLatestSteps(...args));
}

/** Each earlier version is laid on the latest one, and read there again, in a step of its own. */
export function* reviewOnLatestSteps(ctx: Ctx, projectId: string, head: Timeline, fps: number, edits: ThreadEdit[],
  read: ReadVersion): Generator<void, ThreadEdit[]> {
  if (!head.version || !edits.some(e => e.beforeCut)) return edits;
  let media: ReviewMedia | undefined;
  const projectMedia = () => media ??= new Map(ctx.repos.projects.listMedia(projectId).map(m => [m.id, { kind: m.kind, duration: m.duration }]));
  const onLatest: ThreadEdit[] = [], standing = withoutUndoneClips(ctx, projectId, head, read);
  for (const edit of edits) {
    if (!edit.beforeCut || edit.beforeCut.version === head.version) {
      onLatest.push(edit);
      continue;
    }
    yield;
    const version = latestCopy(ctx, projectId, head, fps, edit.beforeCut.version, standing, projectMedia);
    onLatest.push(version && version !== edit.beforeCut.version ? { ...edit, beforeCut: { ...edit.beforeCut, version } } : edit);
  }
  const shown = yield* putBackStrays(ctx, projectId, head, fps, edits, onLatest, read, projectMedia);
  return shown.map((edit, i) => {
    const saved = edits[i]!.beforeCut, view = edit.beforeCut;
    // A reconstructed passage can sit at a different time and contain newer overlays. A partial
    // restoration, however, has different edges and cannot use simple displacements from the old cut.
    if (!saved || !view || saved.version === view.version ||
      Math.abs((saved.removed.end - saved.removed.start) - (view.removed.end - view.removed.start)) > 1e-6) return edit;
    return { ...edit, savedCut: saved };
  });
}

/** Listing the chat needs only saved cut clocks. Reconstruct the comparison when it opens, together
 * with the surrounding cuts the zoomed timeline can show, including those sharing a Before version. */
export function* reviewForList(ctx: Ctx, projectId: string, head: Timeline, fps: number, edits: ThreadEdit[],
  read: ReadVersion, before: "list" | EditRef | undefined): Generator<void, ThreadEdit[]> {
  if (!before) return yield* reviewOnLatestSteps(ctx, projectId, head, fps, edits, read);
  const focus = before !== "list" && (edits.find(e => !e.rejected && matchesEdit(e, before)) ?? edits.find(e => matchesEdit(e, before)));
  const near = new Set<string>();
  if (focus && focus.beforeCut) {
    const at = focus.at ?? focus.range.start;
    const reach = Math.max(ROUND, 2 + (focus.beforeCut.removed.end - focus.beforeCut.removed.start) * 0.15);
    for (const e of edits) if (e.beforeCut && Math.abs((e.at ?? e.range.start) - at) <= reach) near.add(e.beforeCut.version);
  }
  const selected = edits.filter(e => e.beforeCut && near.has(e.beforeCut.version));
  const ready = yield* reviewOnLatestSteps(ctx, projectId, head, fps, selected, read);
  let next = 0;
  return edits.map(e => !e.beforeCut ? e : near.has(e.beforeCut.version) ? ready[next++]! :
    e.beforeCut.version === head.version ? e : { ...e, comparisonPending: true });
}

/** How near two joins are for the cut at one to show round the other, in seconds on the video. */
const ROUND = 8;

type BeforeCut = NonNullable<ThreadEdit["beforeCut"]>;
interface PlacedCut { at: number; shown: BeforeCut; own: BeforeCut }

/** The cuts put back on a latest version, by project, version and the cuts asked about, in their order. */
const strays = new Map<string, (BeforeCut | undefined)[]>();
const STRAYS_KEEP = 500;

/**
 * A cut whose earlier version no longer runs beside the latest one round its join is on the latest video itself, with its
 * footage put back there, and that of the cuts round it. A shot beside it made 0.2 s longer left the player nothing to
 * line the two up by, and the cut showed as a line with none of its footage (2026-12-03).
 */
function* putBackStrays(ctx: Ctx, projectId: string, head: Timeline, fps: number, saved: ThreadEdit[], edits: ThreadEdit[],
  read: ReadVersion, projectMedia: () => ReviewMedia): Generator<void, ThreadEdit[]> {
  const at: number[] = [], cuts: PlacedCut[] = [];
  edits.forEach((edit, i) => {
    if (!edit.beforeCut || edit.at === undefined || edit.rejected || edit.beforeCut.version === head.version) return;
    at.push(i);
    cuts.push({ at: edit.at, shown: edit.beforeCut, own: saved[i]!.beforeCut! });
  });
  if (!cuts.length) return edits;
  const key = contentHash({ projectId, head: head.version, fps, cuts });
  let found = strays.get(key);
  if (!found) {
    try {
      found = yield* placeStrays(ctx, projectId, head, fps, cuts, read, projectMedia);
    } catch (err) {
      ctx.log(`[edit] couldn’t put cuts’ footage back on the latest version ${head.version}: ${errorMessage(err)}`);
      found = [];
    }
    if (strays.size >= STRAYS_KEEP) strays.delete(strays.keys().next().value!);
    strays.set(key, found);
  }
  if (!found.some(Boolean)) return edits;
  const result = [...edits];
  found.forEach((beforeCut, n) => { if (beforeCut) result[at[n]!] = { ...edits[at[n]!]!, beforeCut }; });
  return result;
}

function* placeStrays(ctx: Ctx, projectId: string, head: Timeline, fps: number, cuts: PlacedCut[],
  read: ReadVersion, projectMedia: () => ReviewMedia): Generator<void, (BeforeCut | undefined)[]> {
  const perVersion = <T>(make: (base: Timeline, head: Timeline, fps: number) => T) => {
    const made = new Map<string, T | undefined>();
    return (version: string) => {
      if (!made.has(version)) {
        const base = read(version);
        made.set(version, base && make(base, head, fps));
      }
      return made.get(version);
    };
  };
  const standing = withoutUndoneClips(ctx, projectId, head, read);
  const linesUp = perVersion(cutsLineUp), leftOut = perVersion(stillLeftOut), madeOn = perVersion(({ version }) => savedOn(ctx, projectId, version, standing));
  const lost = new Set<PlacedCut>();
  for (const cut of cuts) {
    yield;
    if (linesUp(cut.shown.version)?.(cut.shown.removed, cut.at) === false) lost.add(cut);
  }
  const result: (BeforeCut | undefined)[] = cuts.map(() => undefined);
  let left = cuts.flatMap((cut, n) => {
    if (![...lost].some(s => Math.abs(s.at - cut.at) <= ROUND)) return [];
    const base = standing(cut.own.version), removed = leftOut(cut.own.version)?.(cut.own.removed, cut.at);
    return base && removed ? [{ n, lost: lost.has(cut), base, removed, at: cut.at, madeOn: madeOn(cut.own.version) }] : [];
  }).sort((a, b) => Number(b.lost) - Number(a.lost));
  // Two cuts that meet at one join can hold the same footage, so each is on a version of its own.
  while (left.some(p => p.lost)) {
    const layer: typeof left = [], later: typeof left = [];
    for (const p of left) (layer.some(l => Math.abs(l.at - p.at) <= 1.5 / fps) ? later : layer).push(p);
    const { timeline, removed } = putBackPassages(head, layer, fps, projectMedia());
    const version = storeVersion(ctx, projectId, timeline, { parent: head.version!, description: LAID }).version!;
    layer.forEach((p, i) => { if (p.lost) result[p.n] = { version, removed: removed[i]! }; });
    left = later;
  }
  return result;
}

const audioEffectsOf = (effects: readonly Effect[] | undefined) =>
  (effects ?? []).filter(e => effectKind(e.type) === "audio");

const nonAudioEffectsOf = (effects: readonly Effect[] | undefined) =>
  (effects ?? []).filter(e => effectKind(e.type) !== "audio");

const trackAudibleMedia = (track: Track) => {
  if (track.kind === "caption" || track.muted) return new Set<string>();
  const ids = new Set<string>();
  for (const clip of track.clips) {
    if (isAudibleClip(clip)) ids.add(clip.mediaId);
  }
  return ids;
};

/**
 * Carry `head`'s latest master and matching track audio effects onto `base` without moving any clips.
 * Used when `reviewCopy` can't lay `head` onto `base`'s clock so `Before` keeps the same loudness and cleanup as `After`.
 */
function withLatestSound(base: Timeline, head: Timeline): Timeline | undefined {
  const headTracks = head.tracks.map(track => ({
    track,
    media: trackAudibleMedia(track),
    audio: audioEffectsOf(track.effects),
  }));
  const headById = new Map(headTracks.filter(t => t.media.size > 0).map(t => [t.track.id, t]));
  const matchHeadTrack = (track: Track, media: Set<string>) => {
    const direct = headById.get(track.id);
    if (direct) return direct;
    // Audio originally on a video track (e.g. v1) may have been split onto a dedicated audio track (e.g. a1).
    const sharing = headTracks.filter(t => t.media.size > 0 && [...media].some(id => t.media.has(id)));
    const preferred = sharing.filter(t => t.track.kind === "audio");
    const candidates = preferred.length ? preferred : sharing;
    if (!candidates.length) return undefined;
    const first = stableStringify(candidates[0]!.audio);
    return candidates.every(t => stableStringify(t.audio) === first) ? candidates[0] : undefined;
  };

  let changed = false;
  const tracks = base.tracks.map(track => {
    const media = trackAudibleMedia(track);
    if (!media.size) return track;
    const match = matchHeadTrack(track, media);
    if (!match) return track;
    if (stableStringify(audioEffectsOf(track.effects)) === stableStringify(match.audio)) return track;
    changed = true;
    const nextEffects = [...nonAudioEffectsOf(track.effects), ...structuredClone(match.audio)];
    return { ...track, effects: nextEffects.length ? nextEffects : undefined };
  });

  const headMasterAudio = audioEffectsOf(head.audioEffects);
  const masterChanged = stableStringify(audioEffectsOf(base.audioEffects)) !== stableStringify(headMasterAudio);
  if (masterChanged) changed = true;
  if (!changed) return undefined;

  const nextMaster = masterChanged
    ? [...nonAudioEffectsOf(base.audioEffects), ...structuredClone(headMasterAudio)]
    : base.audioEffects;
  return {
    ...base,
    tracks,
    audioEffects: nextMaster?.length ? nextMaster : undefined,
  };
}

function latestCopy(ctx: Ctx, projectId: string, head: Timeline, fps: number, version: string, read: ReadVersion, projectMedia: () => ReviewMedia) {
  const key = JSON.stringify([projectId, version, head.version, fps]);
  if (copies.has(key)) return copies.get(key)!;
  let made: string | null = null;
  try {
    const base = read(version);
    const copy = base && (reviewCopy(base, head, fps, savedOn(ctx, projectId, version, read), projectMedia()) ?? withLatestSound(base, head));
    if (copy) made = copy === head ? head.version! : storeVersion(ctx, projectId, copy,
      { parent: head.version!, description: LAID }).version!;
  } catch (err) {
    ctx.log(`[edit] couldn’t lay ${version} on the latest version ${head.version}: ${errorMessage(err)}`);
  }
  if (copies.size >= COPIES_KEEP) copies.delete(copies.keys().next().value!);
  copies.set(key, made);
  return made;
}
