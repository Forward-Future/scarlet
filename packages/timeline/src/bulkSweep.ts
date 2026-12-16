import { sameJson } from "./ids.js";
import { readingBetween } from "./settled.js";
import { clipRange } from "./time.js";
import type { TimeRange } from "./schemaBase.js";
import type { Clip, Timeline, Track } from "./timelineSchema.js";

export type BulkSweepKind = "remove" | "audio" | "effects" | "style" | "transition" | "opacity";

export interface BulkSweep {
  kind: BulkSweepKind;
  /** Number of clips touched by the sweep (at least 3). */
  count: number;
  /** Timeline span from the earliest touched clip's start to the latest touched clip's end. */
  start: number;
  end: number;
}

const MIN_SWEEP_CLIPS = 3;

const SWEEP_FAMILIES: ReadonlyArray<{
  kind: Exclude<BulkSweepKind, "remove">;
  keys: ReadonlySet<string>;
  trackKeys?: ReadonlySet<string>;
  captionsOnly?: boolean;
  excludePrimaryVideo?: boolean;
}> = [
  {
    kind: "audio",
    keys: new Set(["volume", "muted", "enabled", "audioFadeIn", "audioFadeOut", "volumeKeyframes"]),
    trackKeys: new Set(["volume", "muted", "enabled"]),
  },
  {
    kind: "effects",
    keys: new Set(["effects"]),
    trackKeys: new Set(["effects"]),
  },
  {
    kind: "style",
    keys: new Set(["style"]),
    captionsOnly: true,
  },
  {
    kind: "transition",
    keys: new Set(["transitionIn", "transitionOut"]),
  },
  {
    kind: "opacity",
    keys: new Set(["opacity"]),
    excludePrimaryVideo: true,
  },
];

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function safeRange(clip: Clip): TimeRange | undefined {
  try {
    return clipRange(clip);
  } catch {
    return undefined;
  }
}

function diffKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (!sameJson(a[key], b[key])) changed.push(key);
  }
  return changed;
}

function spanOf(ranges: readonly TimeRange[]): { start: number; end: number } | undefined {
  if (!ranges.length) return undefined;
  let start = Infinity;
  let end = -Infinity;
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
    if (r.start < start) start = r.start;
    if (r.end > end) end = r.end;
  }
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end: Math.max(start, end) } : undefined;
}

/**
 * Detect when a save is a single uniform whole-video sweep — either bulk-removing 3+ clips of one non-primary track
 * kind (such as removing all sound effects except wipes), or uniformly updating one non-framing, non-timing property
 * family across 3+ clips (such as adjusting SFX volume, caption styling, transitions, or clip effects across the cut).
 *
 * Returns undefined for cuts, clip additions/splits, framing/punch-in/crop edits, text edits, or mixed changes so
 * distinct spot edits always keep their own rows.
 */
export function bulkSweepOnly(before: Timeline, after: Timeline): BulkSweep | undefined {
  const sweep = readingBetween(before, after, "sweep", () => readBulkSweep(before, after));
  return sweep && { ...sweep };
}

function readBulkSweep(before: Timeline, after: Timeline): BulkSweep | undefined {
  // Resolving an existing marker is allowed; adding or editing markers is not a pure sweep.
  const priorMarkers = new Map(before.markers.map(m => [m.id, m]));
  if (after.markers.length > before.markers.length) return undefined;
  for (const marker of after.markers) {
    const old = priorMarkers.get(marker.id);
    if (!old) return undefined;
    const { resolved: _r1, ...restAfter } = marker;
    const { resolved: _r2, ...restBefore } = old;
    if (stableStringify(restAfter) !== stableStringify(restBefore)) return undefined;
  }

  const primaryVideoTrackId = before.tracks.find(t => t.kind === "video")?.id;
  const primaryOnlyAudioTrackId = !primaryVideoTrackId ? before.tracks.find(t => t.kind === "audio")?.id : undefined;
  const beforeTracks = new Map<string, Track>();
  const beforeClips = new Map<string, { track: Track; clip: Clip; range: TimeRange }>();
  for (const track of before.tracks) {
    beforeTracks.set(track.id, track);
    for (const clip of track.clips) {
      const range = safeRange(clip);
      if (range) beforeClips.set(clip.id, { track, clip, range });
    }
  }

  const afterTracks = new Map<string, Track>();
  const afterClips = new Map<string, { track: Track; clip: Clip; range: TimeRange }>();
  for (const track of after.tracks) {
    if (!beforeTracks.has(track.id)) return undefined;
    afterTracks.set(track.id, track);
    for (const clip of track.clips) {
      if (!beforeClips.has(clip.id)) return undefined;
      const range = safeRange(clip);
      if (range) afterClips.set(clip.id, { track, clip, range });
    }
  }

  // Track-level changes on surviving tracks.
  const changedTrackKeys = new Set<string>();
  let primaryTrackChanged = false;
  for (const [trackId, afterTrack] of afterTracks) {
    const beforeTrack = beforeTracks.get(trackId)!;
    const { clips: _bc, ...bMeta } = beforeTrack;
    const { clips: _ac, ...aMeta } = afterTrack;
    for (const key of diffKeys(bMeta as Record<string, unknown>, aMeta as Record<string, unknown>)) {
      changedTrackKeys.add(key);
      if (trackId === primaryVideoTrackId || trackId === primaryOnlyAudioTrackId) primaryTrackChanged = true;
    }
  }

  const removed: Array<{ track: Track; clip: Clip; range: TimeRange }> = [];
  const updated: Array<{ track: Track; before: Clip; after: Clip; range: TimeRange; keys: string[] }> = [];

  for (const [id, prev] of beforeClips) {
    const next = afterClips.get(id);
    if (!next) {
      removed.push(prev);
      continue;
    }
    if (prev.track.id !== next.track.id) return undefined;
    const keys = diffKeys(prev.clip as unknown as Record<string, unknown>, next.clip as unknown as Record<string, unknown>);
    if (keys.length) updated.push({ track: prev.track, before: prev.clip, after: next.clip, range: next.range, keys });
  }

  // Case 1: Pure bulk clip removal (e.g. removing 30 sound effects, removing 6 sting wipes + paired swooshes, or removing all captions).
  if (removed.length >= MIN_SWEEP_CLIPS && updated.length === 0 && changedTrackKeys.size === 0) {
    if (removed.some(r => r.track.id === primaryVideoTrackId || r.track.id === primaryOnlyAudioTrackId)) return undefined;
    const kinds = new Set(removed.map(r => r.track.kind));
    const overlayWithAudio = [...kinds].every(k => k === "video" || k === "audio");
    if (kinds.size !== 1 && !overlayWithAudio) return undefined;
    const span = spanOf(removed.map(r => r.range));
    if (!span) return undefined;
    return { kind: "remove", count: removed.length, ...span };
  }

  // Case 2: Pure uniform non-framing, non-timing property sweep across 3+ clips. Uniform means one change made to every
  // clip: the same properties, each set to one value or moved by one amount. Separate fixes that happen to touch the
  // same kind of property (a level here, a fade there) are separate edits.
  if (removed.length === 0 && updated.length >= MIN_SWEEP_CLIPS) {
    if (!uniformUpdates(updated) && (changedTrackKeys.size || !uniformGradeEdit(updated))) return undefined;
    // Switching the main footage off or on takes it out of or puts it back in the video: never a sweep.
    const primary = (u: { track: Track }) => u.track.id === primaryVideoTrackId || u.track.id === primaryOnlyAudioTrackId;
    if (updated.some(u => primary(u) && u.keys.includes("enabled")) || (primaryTrackChanged && changedTrackKeys.has("enabled"))) return undefined;
    const allChangedKeys = new Set<string>();
    for (const item of updated) {
      for (const k of item.keys) allChangedKeys.add(k);
    }
    for (const family of SWEEP_FAMILIES) {
      if (![...allChangedKeys].every(k => family.keys.has(k))) continue;
      if (changedTrackKeys.size > 0 && (!family.trackKeys || ![...changedTrackKeys].every(k => family.trackKeys!.has(k)))) continue;
      if (family.captionsOnly && !updated.every(u => u.after.kind === "caption")) continue;
      if (family.excludePrimaryVideo && updated.some(u => u.track.id === primaryVideoTrackId)) continue;
      const span = spanOf(updated.map(u => u.range));
      if (!span) return undefined;
      return { kind: family.kind, count: updated.length, ...span };
    }
  }

  return undefined;
}

/** Compare the grade layers a preview added, including a possible replacement at a shared index.
 * Each shot keeps the rest of its own effect stack, including its sound. */
function uniformGradeEdit(updated: ReadonlyArray<{ track: Track; before: Clip; after: Clip; keys: string[] }>): boolean {
  let common: string | undefined;
  return updated.every(({ track, before, after, keys }) => {
    if (track.kind !== "video" || before.kind !== "media" || after.kind !== "media" ||
        keys.length !== 1 || keys[0] !== "effects") return false;
    const from = before.effects, to = after.effects;
    if (to.length < from.length) return false;
    let replaced = -1;
    for (const [i, effect] of from.entries()) {
      if (stableStringify(effect) === stableStringify(to[i])) continue;
      if (replaced >= 0 || effect.type !== "grade") return false;
      replaced = i;
    }
    const layers = to.slice(from.length);
    if (replaced >= 0) layers.unshift(to[replaced]!);
    if (!layers.length || layers.some(e => e.type !== "grade" || !e.enabled)) return false;
    const edit = stableStringify([replaced, layers]);
    common ??= edit;
    return common === edit;
  });
}

const SAME = 1e-6;

/** Every clip had the same properties changed, each to one value or by one amount (added, or scaled for a level). */
function uniformUpdates(updated: ReadonlyArray<{ before: Clip; after: Clip; keys: string[] }>): boolean {
  const keys = [...updated[0]!.keys].sort();
  if (updated.some(u => u.keys.length !== keys.length || [...u.keys].sort().some((k, i) => k !== keys[i]))) return false;
  return keys.every(key => {
    const values = updated.map(u => ({ from: (u.before as unknown as Record<string, unknown>)[key], to: (u.after as unknown as Record<string, unknown>)[key] }));
    const first = stableStringify(values[0]!.to);
    if (values.every(v => stableStringify(v.to) === first)) return true;
    if (!values.every(v => typeof v.from === "number" && typeof v.to === "number")) return false;
    const nums = values as Array<{ from: number; to: number }>;
    const by = nums[0]!.to - nums[0]!.from;
    if (nums.every(v => Math.abs(v.to - v.from - by) <= SAME)) return true;
    if (nums.some(v => v.from <= 0)) return false;
    const scale = nums[0]!.to / nums[0]!.from;
    return nums.every(v => Math.abs(v.to / v.from - scale) <= SAME * Math.max(1, scale));
  });
}

/**
 * Fallback sweep detector using only stored `ops` and `ranges` when before/after timelines aren't loaded yet
 * (for example, client-side initial thread edit listing before `threadEdits` resolves from the engine).
 */
export function bulkSweepFromOps(
  ops: readonly Record<string, unknown>[] | undefined,
  ranges: readonly TimeRange[],
): BulkSweep | undefined {
  if (!ops?.length || ops.length < MIN_SWEEP_CLIPS || ranges.length < MIN_SWEEP_CLIPS) return undefined;
  const span = spanOf(ranges);
  if (!span) return undefined;

  // A removal's ops don't say which track each clip was on. The lists read without timelines go by this, so removals
  // still read as one sweep here; the main footage is taken out with ripples, not clip removals.
  if (ops.every(op => op.op === "removeClip" && typeof op.clipId === "string")) {
    const ids = new Set(ops.map(op => op.clipId as string));
    if (ids.size >= MIN_SWEEP_CLIPS) return { kind: "remove", count: ids.size, ...span };
    return undefined;
  }

  // Updates read as a sweep only when the ops show it is one: one patch for every clip. Switching clips off or on
  // waits for the timelines, which say whether they are the main footage.
  if (ops.every(op => op.op === "updateClip" && typeof op.clipId === "string" && op.patch && typeof op.patch === "object")) {
    const ids = new Set(ops.map(op => op.clipId as string));
    if (ids.size !== ops.length || ids.size < MIN_SWEEP_CLIPS) return undefined;
    // One patch for every clip: the same properties set to the same values.
    const patches = ops.map(op => stableStringify(op.patch));
    if (patches.some(p => p !== patches[0])) return undefined;
    const keys = Object.keys(ops[0]!.patch as Record<string, unknown>);
    if (!keys.length || keys.includes("enabled")) return undefined;
    for (const family of SWEEP_FAMILIES) {
      if (family.excludePrimaryVideo || family.captionsOnly) continue;
      if (keys.every(k => family.keys.has(k))) return { kind: family.kind, count: ids.size, ...span };
    }
  }

  return undefined;
}
