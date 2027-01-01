import { applyOpInPlace, clipRange, findClip, shiftClip, splitClip, splitEditWords, transitionDetailLabel, transitionKindLabel, type Change, type Clip, type MediaAsset, type MediaClip, type Timeline, type TimelineOp, type TimeRange, type Transition } from "@scarlet/timeline";
import { namedTimelineEdits, settled, type EditKind, type ThreadEdit } from "@scarlet/shared";
import { distinctClock } from "./format";

type Op = Record<string, unknown>;

/** Kinds whose card says exactly what they did, read from the change's own steps. A cut's words are read elsewhere. */
const DETAILED = new Set<EditKind>(["overlay", "graphic", "text", "zoom", "reframe", "audio", "dip", "voice", "speed", "transition", "split"]);
/** A step this far either side of an edit still lands on it: Scarlet's times and a clip's edge differ by rounding. */
const SLACK = 0.5;
/** Two stretches that share less than this only touch. */
const TOUCH = 0.05;
/** A quote longer than this is cut short. */
const QUOTE_MOST = 90;

const roundedPercent = (value: number) => Math.round(value * 100);
const percent = (value: number) => `${roundedPercent(value)}%`;
const degrees = (value: number) => `${Math.round(value * 10) / 10}°`;
const seconds = (value: number) => `${Math.round(value * 10) / 10} s`;
const maskWords = (mask: { shape?: unknown; angle?: unknown } | undefined, animated: boolean) => {
  const shape = mask?.shape;
  const suffix = animated ? "reveal" : "mask";
  if (shape === "circle") return `Circular ${suffix}`;
  if (shape === "rect") return `Window ${suffix}`;
  const angle = typeof mask?.angle === "number" ? Math.abs(mask.angle % 90) : 0;
  return angle > 1 && angle < 89 ? `Diagonal ${suffix}` : `Split-screen ${suffix}`;
};
const plainName = (name: string) => name.replace(/\.[a-z0-9]{2,5}$/i, "");
/**
 * Default camera, phone, and screen-recorder names (such as "2026-11-24 10-26-50" or "IMG_4821") tell the editor
 * nothing about what is in the clip, so the card leaves them out unless the clip has a label of its own.
 */
const RAW_MEDIA_NAME = /^(?:(?:screen\s*recording|screenshot|recording|cleanshot|movie\s*recording|audio\s*recording|video|audio|capture|clip|take)[\s_-]*)?(?:\d{4}[-_.]\d{2}[-_.]\d{2}(?:(?:[\s_T-]+|[\s_]+at[\s_]+)\d{1,2}[-_.:]\d{2}(?:[-_.:]\d{2})?(?:[\s_]*(?:am|pm))?)?|\d{8}[_-]\d{6,9})[\s_-]*(?:\(\d+\)|\d+)?$|^(?:img|vid|mov|mvi|dsc|dscf|dscn|pxl|dji|gopr|gh\d{2}|gx\d{2}|mah|clip|rec|cam|c|a\d{3}c\d{3})[_-]?\d{3,}(?:[_-][a-z0-9]+)*$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^\d+$/i;
const helpfulName = (name: string | undefined) => {
  const clean = name?.trim();
  return clean && !RAW_MEDIA_NAME.test(plainName(clean)) ? clean : undefined;
};
const quote = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat ? `“${flat.length > QUOTE_MOST ? `${flat.slice(0, QUOTE_MOST - 1).trimEnd()}…` : flat}”` : undefined;
};
const gain = (volume: number) => {
  if (volume <= 0) return "muted";
  const db = Math.round(20 * Math.log10(volume));
  return db === 0 ? "at full level" : `${db > 0 ? "+" : "−"}${Math.abs(db)} dB`;
};
const decibels = (db: number) => {
  const whole = Math.round(db);
  return whole === 0 ? "0 dB" : `${whole > 0 ? "+" : "−"}${Math.abs(whole)} dB`;
};
/**
 * How a clip's volume keyframes move its level, on top of its volume: how far it goes and in how many places, as runs
 * of keys under (or over) the clip's own level.
 */
const levelWords = (keys: unknown, volume: number) => {
  if (!Array.isArray(keys)) return;
  const dbs = (keys as { time?: unknown; db?: unknown }[]).filter(k => typeof k?.db === "number" && typeof k.time === "number")
    .sort((a, b) => (a.time as number) - (b.time as number)).map(k => k.db as number);
  if (!dbs.length) return;
  const low = Math.min(...dbs), high = Math.max(...dbs);
  const down = low < 0 && -low >= high;
  const runs = dbs.filter((db, i) => (down ? db < 0 : db > 0) && !(i > 0 && (down ? dbs[i - 1]! < 0 : dbs[i - 1]! > 0))).length;
  const base = volume > 0 ? 20 * Math.log10(volume) : 0;
  if (!runs) return;
  return `${down ? "down" : "up"} to ${decibels(base + (down ? low : high))}${runs > 1 ? ` in ${runs} places` : ""}`;
};
const cleanupOf = (effects: unknown) => Array.isArray(effects)
  ? (effects as { type?: unknown; enabled?: unknown; params?: { mix?: unknown } }[]).find(e => e?.type === "voiceCleanup" && e.enabled !== false)
  : undefined;
const voiceWords = (effects: unknown) => {
  const cleanup = cleanupOf(effects);
  if (!cleanup) return;
  const mix = cleanup.params?.mix;
  return typeof mix === "number" && mix < 1 ? `at ${percent(Math.max(0, mix))}` : "";
};
const transitionWords = (t: Partial<Transition>) => transitionDetailLabel(t, ", ");

/** How far a join is from where a transition edit is: from `edit.at` when located by the server, else from the stretch it names. */
const offJoin = (edit: { range: TimeRange; at?: number }, join: number) =>
  edit.at === undefined ? Math.max(0, edit.range.start - join, join - edit.range.end) : Math.abs(join - edit.at);

/** Resolve the specific transition data for a transition edit from its change ops or the timeline. */
export function findEditTransition(
  change: Pick<Change, "ops"> | undefined,
  edit: { kind?: EditKind; range: TimeRange; at?: number },
  timeline?: Timeline | null,
): Partial<Transition> | undefined {
  if (edit.kind !== "transition") return undefined;
  const middle = edit.at ?? (edit.range.start + edit.range.end) / 2;
  const nearest = (found: { tx: Partial<Transition>; join?: number }[]) => found
    .flatMap(({ tx, join }) => join !== undefined && offJoin(edit, join) <= SLACK ? [{ tx, join }] : [])
    .sort((a, b) => offJoin(edit, a.join) - offJoin(edit, b.join) || Math.abs(a.join - middle) - Math.abs(b.join - middle))[0]?.tx;
  const clips = new Map<string, Clip>();
  for (const track of timeline?.tracks ?? []) {
    for (const clip of track.clips) if (!clips.has(clip.id)) clips.set(clip.id, clip);
  }
  const ops = (change?.ops ?? []) as Op[];
  const found: { tx: Partial<Transition>; join?: number }[] = [];
  for (const op of ops) {
    if (op.op !== "updateClip") continue;
    const patch = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : undefined;
    const tx = patch?.transitionIn && typeof patch.transitionIn === "object" ? patch.transitionIn as Partial<Transition> : undefined;
    if (!tx?.type) continue;
    const clip = typeof op.clipId === "string" ? clips.get(op.clipId) : undefined;
    found.push({ tx, join: clip?.kind === "media" ? clip.timelineIn : undefined });
  }
  // Saved with others, one that matches none of them isn't called by another's name.
  return nearest(found) ?? (found.length === 1 ? found[0]!.tx : undefined) ?? nearest((timeline?.tracks ?? []).flatMap(track => track.kind !== "video" ? []
    : track.clips.flatMap(clip => clip.kind === "media" && clip.transitionIn ? [{ tx: clip.transitionIn, join: clip.timelineIn }] : [])));
}

/** Specific transition style label for a transition edit (e.g. "Whip pan", "Dissolve", "Film burn", "Ink sweep"). */
export function editTransitionWord(
  edit: { kind?: EditKind; range: TimeRange; at?: number },
  change?: Pick<Change, "ops">,
  timeline?: Timeline | null,
): string | undefined {
  return transitionKindLabel(findEditTransition(change, edit, timeline));
}

interface EditDetailContext {
  /** The working cut, or for a whole-timeline save the version it made. */
  timeline?: Timeline | null;
  /** The version the edit's save was applied to, for the settings it changed. */
  before?: Timeline | null;
  /** The version its steps were written on, for their times: `before`, unless another save landed first. */
  writtenOn?: Timeline | null;
  media: readonly Pick<MediaAsset, "id" | "name">[];
  fps?: number;
}

type DetailEdit = { kind?: EditKind; range: TimeRange; at?: number; label?: string }
  & Partial<Pick<ThreadEdit, "changeId" | "spot" | "previous" | "decision" | "affected">>;

/**
 * The edit where its own save put it, in the clock that save's steps run in. A listed edit's range is on the working
 * cut, which every later cut or insert moves, so a step read against it landed on another edit of the same save, or on
 * none. The edit itself when that place isn't known, or isn't on the version a whole-timeline save is read from. `others`
 * is where the save put its other edits.
 */
function asSaved(change: Partial<Change>, edit: DetailEdit, timeline?: Timeline | null): { saved: DetailEdit; others?: TimeRange[] } {
  const { ranges = [], appliedWindows, approvedSpots } = change;
  const ops = (change.ops ?? []) as Op[];
  if (!ops.length && timeline?.version !== change.toVersion) return { saved: edit };
  // Unnamed edits are numbered as they were applied: as they were saved, unless some were left out or split on the way.
  const places = namedTimelineEdits(change as Change)?.map(e => e.range)
    ?? (approvedSpots || (appliedWindows && appliedWindows.length !== ranges.length) ? [] : ranges);
  const members = edit.decision?.members ?? [edit];
  const ofSave = (parts: readonly { changeId?: string; split?: true }[]) => parts.filter(part => (part.changeId ?? edit.changeId) === change.id);
  // An older save of one small change to many clips is one edit, at its first one's spot, with a part for each clip: on a
  // row of its own, or on one it shares with other saves. A row in parts whose save placed a clip is that clip, split since.
  const ownParts = edit.affected ? ofSave(edit.affected) : [];
  const sweep = edit.affected && ofSave(members).length === 1 && (members.length === 1 || ownParts.length > 1)
    && !ownParts.some(part => part.split) && !ops.some(op =>
    op.op === "addClip" || op.op === "addTrack" || (op.patch as { mediaId?: unknown } | undefined)?.mediaId !== undefined);
  const own = sweep ? places : [...members, ...edit.previous ?? []]
    .flatMap(ref => ref.changeId === change.id && places[ref.spot ?? -1] || []);
  if (!own.length) return { saved: edit };
  const start = Math.min(...own.map(r => r.start)), end = Math.max(...own.map(r => r.end));
  // An edit at a point is listed with the footage around it.
  const range = edit.at === undefined ? { start, end } : { start: start + edit.range.start - edit.at, end: end + edit.range.end - edit.at };
  return { saved: { ...edit, ...(edit.at !== undefined && { at: start }), range }, others: places.filter(place => !own.includes(place)) };
}

/** Where a save's own cuts and gaps leave a clip that was placed once `step` of its steps had run. */
function settler(ops: readonly Op[]) {
  const ripples = ops.flatMap((op, i) => op.op === "rippleDelete" || op.op === "rippleInsertGap" ? [{ op, i }] : []);
  return (range: TimeRange | undefined, step: number) => {
    const later = ripples.flatMap(({ op, i }) => i >= step ? [op] : []);
    // Read just inside the clip: a gap that opens at one of its ends stays outside it.
    return range && { start: settled(range.start + 0.001, later), end: settled(range.end - 0.001, later) };
  };
}

/**
 * Where a save left each clip its steps name, found by running them again on the version they were written on: the save
 * itself can move a clip along, split it or change its length. One it took out is where it last was.
 */
function placesLeft(ops: readonly TimelineOp[], from: Timeline | null | undefined) {
  const places = new Map<string, TimeRange>();
  if (!from || !ops.length) return places;
  // Only those clips: where they go doesn't depend on the rest, and a long video has thousands.
  const settle = settler(ops), named = new Set(ops.flatMap(op => "clipId" in op ? [op.clipId] : []));
  const cut = structuredClone({ ...from, tracks: from.tracks.map(t => ({ ...t, clips: t.clips.filter(c => named.has(c.id)) })) });
  for (const [step, op] of ops.entries()) try {
    const removed = op.op === "removeClip" ? findClip(cut, op.clipId) : undefined;
    if (removed) places.set(removed.id, settle(clipRange(removed), step + 1)!);
    applyOpInPlace(cut, op);
  } catch { /* A step that can't run again moves nothing. */ }
  for (const track of cut.tracks) for (const clip of track.clips) places.set(clip.id, clipRange(clip));
  return places;
}

function detailContext(target: TimeRange, media: EditDetailContext["media"], others: TimeRange[] = []) {
  const mediaName = (clip: Clip | undefined) => {
    if (clip?.kind !== "media") return;
    const labeled = helpfulName(clip.label);
    if (labeled) return labeled;
    const file = media.find(m => m.id === clip.mediaId);
    return file && helpfulName(plainName(file.name));
  };
  const rangeOf = (clip: Clip | undefined) => {
    if (!clip) return;
    try { return clipRange(clip); } catch { return; }
  };
  // A clip that only touches an edit of some length belongs to the edit beside it: a punch-in starting where an inset ends.
  // One that a shorter edit inside it covers whole belongs to that edit: a sound set down over music this one set.
  const within = (a: TimeRange, b: TimeRange) => a.start >= b.start - TOUCH && a.end <= b.end + TOUCH;
  const inside = others.filter(other => within(other, target) && !within(target, other));
  const near = (range: TimeRange | undefined) => !range || (range.start <= target.end + SLACK && range.end >= target.start - SLACK
    && (target.end - target.start <= TOUCH || range.end - range.start <= TOUCH
      || Math.min(range.end, target.end) - Math.max(range.start, target.start) > TOUCH) && !inside.some(other => within(range, other)));

  return { mediaName, rangeOf, near };
}

/**
 * One plain line that says exactly what an edit did, from the steps of the change that made it: the words a caption
 * reads, the file laid over the picture, how far a zoom goes, how loud the sound now plays, how far a join's sound
 * leads or trails its picture. None when the steps say nothing a line can name, or the edit is a cut, whose words are
 * read from its transcript. `fps` lets a split edit under a second read in frames.
 */
export function editDetail(change: Partial<Change> | undefined, edit: DetailEdit,
  { timeline, before, writtenOn, media, fps }: EditDetailContext): string | undefined {
  if (!change || !edit.kind || !DETAILED.has(edit.kind)) return;
  const { saved, others } = asSaved(change, edit, timeline);
  if (!change.ops?.length) edit = saved;
  if (edit.kind === "transition") {
    const tx = findEditTransition(change, edit, timeline);
    if (tx) return transitionWords(tx);
  }
  const { mediaName, rangeOf, near } = detailContext(edit.range, media);

  // Whole-timeline saves carry no ops: read the framing, text, speed, or overlay directly from the clips in this range.
  if (!change?.ops?.length) {
    if (!timeline) return;
    const overlapOf = (r: TimeRange | undefined) => !r ? 0
      : Math.min(r.end, edit.range.end) - Math.max(r.start, edit.range.start);
    const baseVideoId = timeline.tracks.find(t => t.kind === "video")?.id;
    if (edit.kind === "zoom" || edit.kind === "reframe") {
      type Candidate = { clip: Extract<Clip, { kind: "media" }>; overlap: number; startDist: number; isBase: boolean };
      const hits: Candidate[] = [];
      for (const track of timeline.tracks) {
        if (track.kind !== "video") continue;
        for (const clip of track.clips) {
          if (clip.kind !== "media" || clip.enabled === false) continue;
          const r = rangeOf(clip);
          const ov = overlapOf(r);
          if (!r || ov <= TOUCH) continue;
          hits.push({ clip, overlap: ov, startDist: Math.abs(r.start - edit.range.start), isBase: track.id === baseVideoId });
        }
      }
      hits.sort((a, b) => Number(b.isBase) - Number(a.isBase) || b.overlap - a.overlap || a.startDist - b.startDist);
      for (const { clip } of hits) {
        const rawKfs = clip.keyframes ?? [];
        const scales = rawKfs.map(k => k.transform?.scale).filter((s): s is number => typeof s === "number");
        const fromPct = scales.length > 1 ? roundedPercent(scales[0]!) : undefined;
        const toPct = scales.length > 1 ? roundedPercent(scales.at(-1)!) : undefined;
        if (fromPct !== undefined && toPct !== undefined && fromPct !== toPct) {
          if (edit.kind === "zoom" && scales.some(s => roundedPercent(s) > 100)) return `Zooms ${fromPct}% → ${toPct}%`;
          if (edit.kind === "reframe" && scales.every(s => roundedPercent(s) <= 100)) return `Scales ${fromPct}% → ${toPct}%`;
        }
        if (edit.kind === "reframe") {
          const maskKfs = rawKfs.filter(k => k.mask);
          if (clip.mask || maskKfs.length) return maskWords(clip.mask ?? maskKfs[0]?.mask, maskKfs.length > 1);
          const rotations = rawKfs.map(k => k.transform?.rotation).filter((r): r is number => typeof r === "number");
          if (rotations.length > 1 && rotations[0] !== rotations.at(-1)) return `Rotates ${degrees(rotations[0]!)} → ${degrees(rotations.at(-1)!)}`;
        }
        const tr = clip.transform;
        if (tr) {
          if (edit.kind === "zoom" && typeof tr.scale === "number" && roundedPercent(tr.scale) > 100) return `Zoom to ${percent(tr.scale)}`;
          if (edit.kind === "reframe") {
            if (typeof tr.scale === "number" && roundedPercent(tr.scale) < 100) return `Inset at ${percent(tr.scale)}`;
            if (typeof tr.rotation === "number" && Math.abs(tr.rotation) > 0.1) return `Rotated ${degrees(tr.rotation)}`;
          }
        }
      }
      return;
    }
    if (edit.kind === "text") {
      const caps = timeline.tracks.flatMap(t => t.clips)
        .filter((c): c is Extract<Clip, { kind: "caption" }> => c.kind === "caption" && c.enabled !== false && near(rangeOf(c)))
        .map(c => quote(c.text)).filter((s): s is string => !!s);
      const unique = [...new Set(caps)];
      if (!unique.length) return;
      return unique.length > 2 ? `${unique.slice(0, 2).join(" · ")} · ${unique.length - 2} more` : unique.join(" · ");
    }
    if (edit.kind === "speed") {
      for (const track of timeline.tracks) {
        for (const clip of track.clips) {
          if (clip.kind !== "media" || clip.enabled === false || overlapOf(rangeOf(clip)) <= TOUCH) continue;
          if (clip.freezeFrame) return "Freeze frame";
          if (clip.reverse) return "Reversed";
          if (typeof clip.speed === "number" && Math.abs(clip.speed - 1) > 0.01) return `${Math.round(clip.speed * 100) / 100}× speed`;
        }
      }
      return;
    }
    if (edit.kind === "broll" || edit.kind === "graphic" || edit.kind === "overlay") {
      const names = [...new Set(timeline.tracks
        .filter(t => t.kind === "video" && t.id !== baseVideoId)
        .flatMap(t => t.clips)
        .filter(c => c.enabled !== false && overlapOf(rangeOf(c)) > TOUCH)
        .map(c => c.kind === "color" ? "A color card" : mediaName(c))
        .filter((s): s is string => !!s))];
      if (!names.length) return;
      return names.length > 2 ? `${names.slice(0, 2).join(" · ")} · ${names.length - 2} more` : names.join(" · ");
    }
    return;
  }

  const ops = change.ops as Op[];
  const clips = new Map<string, Clip>();
  const clipTrackOf = new Map<string, string>();
  /** The clip each piece the change split off was part of. */
  const splitFrom = new Map<string, string>();
  const trackOf = new Map<string, { kind: string; name: string }>();
  const baseVideoId = timeline?.tracks.find(t => t.kind === "video")?.id;
  for (const track of timeline?.tracks ?? []) {
    trackOf.set(track.id, { kind: track.kind, name: track.name });
    for (const clip of track.clips) {
      if (!clips.has(clip.id)) clips.set(clip.id, clip);
      if (!clipTrackOf.has(clip.id)) clipTrackOf.set(clip.id, track.id);
    }
  }
  for (const op of ops) {
    const track = op.op === "addTrack" ? op.track as { id?: string; kind?: string; name?: string; clips?: Clip[] } | undefined : undefined;
    if (track?.id && track.kind) {
      trackOf.set(track.id, { kind: track.kind, name: track.name ?? "" });
      if (Array.isArray(track.clips)) {
        for (const clip of track.clips) if (!clipTrackOf.has(clip.id)) clipTrackOf.set(clip.id, track.id);
      }
    }
    if (op.op === "addClip" && typeof op.trackId === "string") {
      const clip = op.clip as { id?: unknown } | undefined;
      if (typeof clip?.id === "string" && !clipTrackOf.has(clip.id)) clipTrackOf.set(clip.id, op.trackId);
    }
    if (op.op === "splitClip" && typeof op.clipId === "string" && typeof op.newClipId === "string") {
      const parentTrack = clipTrackOf.get(op.clipId);
      if (parentTrack && !clipTrackOf.has(op.newClipId)) clipTrackOf.set(op.newClipId, parentTrack);
      splitFrom.set(op.newClipId, splitFrom.get(op.clipId) ?? op.clipId);
    }
  }
  // A graphic or overlay save often bundles a camera side-shift on the base video track to make room beside the
  // speaker. That framing shift is support for the graphic, not a separate zoom to tack onto the graphic's heading.
  const hasOverlaidClip = edit.kind === "graphic" || (edit.kind === "overlay" && ops.some(op => {
    if (op.op === "addClip" && typeof op.trackId === "string") {
      const track = trackOf.get(op.trackId);
      return track?.kind === "video" && op.trackId !== baseVideoId;
    }
    if (op.op === "addTrack") {
      const track = op.track as { id?: string; kind?: string; clips?: Clip[] } | undefined;
      return track?.kind === "video" && track.id !== baseVideoId && Array.isArray(track.clips) && track.clips.length > 0;
    }
    return false;
  }));

  const timed = saved === edit ? [] : ops, nearSaved = detailContext(saved.range, media, others).near, settle = settler(timed);
  const added = (clip: Clip, step: number) => nearSaved(settle(rangeOf(clip), step + 1));
  const leftAt = placesLeft(timed as TimelineOp[], [writtenOn, before].find(t => t?.version === change.fromVersion));
  // A changed clip is this edit's where the save left it: a later cut can take the clip out, or leave this edit's part of
  // a long one under another id. Without the version to tell that from, it is where it plays now.
  const changed = (id: unknown) => {
    const then = leftAt.get(id as string), now = clips.get(id as string);
    if (then) return nearSaved(then);
    // One only that save knew can't be placed. It is this edit's when the save made no other.
    return now ? near(rangeOf(now)) : (change.timelineEdits ?? change.ranges ?? []).length < 2;
  };

  const saidAddedClip = (clip: Clip | undefined, trackId: unknown, step: number): (string | undefined)[] => {
    if (!clip || !added(clip, step)) return [];
    if (clip.kind === "caption") return [quote(clip.text)];
    if (clip.kind === "color") return ["A color card"];
    const name = mediaName(clip);
    const track = typeof trackId === "string" ? trackOf.get(trackId) : undefined;
    const moves = levelWords(clip.volumeKeyframes, clip.volume ?? 1), cleaned = voiceWords(clip.effects);
    const sound = [moves && `${name ?? "Sound"} ${moves}`, cleaned !== undefined ? `Voice cleanup${cleaned ? ` ${cleaned}` : ""}` : undefined];
    if (track?.kind === "audio") {
      const added = name ? `Added ${name}${clip.volume !== undefined && clip.volume !== 1 ? `, ${gain(clip.volume)}` : ""}`
        : clip.volume !== undefined && clip.volume !== 1 ? `Added sound, ${gain(clip.volume)}` : undefined;
      return [added, ...sound];
    }
    return [name, ...sound];
  };

  const said = (op: Op, step: number): (string | undefined)[] => {
    if (op.op === "addClip") return saidAddedClip(op.clip as Clip | undefined, op.trackId, step);
    if (op.op === "addTrack") {
      const track = op.track as { id?: string; clips?: Clip[] } | undefined;
      return Array.isArray(track?.clips) ? track.clips.flatMap(clip => saidAddedClip(clip, track.id, step)) : [];
    }
    if (op.op === "updateClip") {
      const clip = typeof op.clipId === "string" ? clips.get(op.clipId) : undefined;
      if (!changed(op.clipId)) return [];
      const patch = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
      const name = mediaName(clip);
      const lines: (string | undefined)[] = [];
      const isBundledCameraFraming = hasOverlaidClip && baseVideoId !== undefined && typeof op.clipId === "string" && clipTrackOf.get(op.clipId) === baseVideoId;
      const transform = patch.transform as { scale?: unknown; rotation?: unknown; flipX?: unknown; flipY?: unknown; borderWidth?: unknown; shadow?: unknown } | undefined;
      const rawKfs = Array.isArray(patch.keyframes)
        ? (patch.keyframes as { transform?: { scale?: unknown; rotation?: unknown; cropLeft?: unknown; cropRight?: unknown; cropTop?: unknown; cropBottom?: unknown }; mask?: Record<string, unknown> }[])
        : [];
      if (!isBundledCameraFraming) {
        const keyframes = rawKfs.map(k => k.transform?.scale).filter((s): s is number => typeof s === "number");
        const fromPct = keyframes.length > 1 ? roundedPercent(keyframes[0]!) : undefined;
        const toPct = keyframes.length > 1 ? roundedPercent(keyframes.at(-1)!) : undefined;
        if (fromPct !== undefined && toPct !== undefined && fromPct !== toPct) {
          if (edit.kind !== "reframe" || keyframes.every(s => roundedPercent(s) <= 100)) {
            lines.push(`${edit.kind === "zoom" ? "Zooms" : "Scales"} ${fromPct}% → ${toPct}%`);
          }
        } else if (typeof transform?.scale === "number") {
          const pct = roundedPercent(transform.scale);
          if (pct > 100 && edit.kind !== "reframe") lines.push(`Zoom to ${pct}%`);
          else if (pct < 100) lines.push(`Inset at ${pct}%`);
        }
        const rotations = rawKfs.map(k => k.transform?.rotation).filter((r): r is number => typeof r === "number");
        if (rotations.length > 1 && rotations[0] !== rotations.at(-1)) {
          lines.push(`Rotates ${degrees(rotations[0]!)} → ${degrees(rotations.at(-1)!)}`);
        } else if (typeof transform?.rotation === "number" && Math.abs(transform.rotation) > 0.1) {
          lines.push(`Rotated ${degrees(transform.rotation)}`);
        }
        const cropAnim = (["cropLeft", "cropRight", "cropTop", "cropBottom"] as const).some(side => {
          const vals = rawKfs.map(k => k.transform?.[side]).filter((v): v is number => typeof v === "number");
          return vals.length > 1 && vals.some(v => v !== vals[0]);
        });
        if (cropAnim) lines.push("Animated crop");
        const maskKfs = rawKfs.filter(k => k.mask && typeof k.mask === "object");
        if (patch.mask === null) {
          lines.push("Removed mask");
        } else if ((patch.mask && typeof patch.mask === "object") || maskKfs.length > 0) {
          const clipMask = clip?.kind === "media" ? clip.mask : undefined;
          const maskObj = (patch.mask && typeof patch.mask === "object" ? patch.mask : clipMask) as { shape?: unknown; angle?: unknown } | undefined;
          lines.push(maskWords(maskObj, maskKfs.length > 1));
        }
        // A patch sets the whole transform, so a zoom on a mirrored shot repeats its mirror. Until the version the edit was
        // made on is read, a zoom is taken to do only that.
        const origin = splitFrom.get(op.clipId as string) ?? op.clipId;
        const had = before?.tracks.flatMap(t => t.clips).find((c): c is MediaClip => c.kind === "media" && c.id === origin)?.transform;
        const flips = (side: "flipX" | "flipY") => !!transform?.[side] && (before ? !had?.[side] : edit.kind !== "zoom");
        if (flips("flipX") && flips("flipY")) lines.push("Flipped horizontally & vertically");
        else if (flips("flipX")) lines.push("Flipped horizontally");
        else if (flips("flipY")) lines.push("Flipped vertically");
        const hasBorder = typeof transform?.borderWidth === "number" && transform.borderWidth > 0;
        const hasShadow = Boolean(transform?.shadow);
        if (hasBorder && hasShadow) lines.push("Border & drop shadow");
        else if (hasBorder) lines.push("Border");
        else if (hasShadow) lines.push("Drop shadow");
      }
      if (typeof patch.volume === "number") lines.push(`${name ? `${name} ` : "Sound "}${gain(patch.volume)}`);
      if ("volumeKeyframes" in patch) {
        const volume = typeof patch.volume === "number" ? patch.volume : clip?.kind === "media" ? clip.volume ?? 1 : 1;
        const moves = levelWords(patch.volumeKeyframes, volume);
        lines.push(moves ? `${name ?? "Sound"} ${moves}` : `${name ? `${name} back` : "Sound back"} to a steady level`);
      }
      // Voice cleanup is named only where this edit put it on or changed it, read against the version the edit was made
      // on: an edit to another effect of a clip already cleaned didn't. Until that version is read, only a voice edit did.
      // A piece the edit split off had what the clip it came from had.
      const source = splitFrom.get(op.clipId as string) ?? op.clipId;
      const was = before?.tracks.flatMap(t => t.clips).find(c => c.id === source);
      const cleanupChanged = before ? JSON.stringify(cleanupOf(patch.effects)) !== JSON.stringify(cleanupOf(was?.kind === "media" ? was.effects : undefined))
        : edit.kind === "voice";
      if ("effects" in patch && cleanupChanged) {
        const cleaned = voiceWords(patch.effects);
        if (cleaned !== undefined) lines.push(`Voice cleanup${name ? ` on ${name}` : ""}${cleaned ? ` ${cleaned}` : ""}`);
      }
      if ("effects" in patch && Array.isArray(patch.effects)) {
        const types = new Set((patch.effects as { type?: unknown; enabled?: unknown }[])
          .filter(e => e?.enabled !== false && typeof e?.type === "string").map(e => e.type as string));
        if (types.has("spotBlur")) lines.push("Blurs a region");
        if (types.has("pixelate")) lines.push("Pixelates a region");
        if (types.has("flip")) lines.push("Flipped");
        if (types.has("deesser")) lines.push("De-esser");
        if (types.has("declick")) lines.push("Click removal");
      }
      if (typeof patch.audioFadeIn === "number" && patch.audioFadeIn > 0) lines.push(`Sound fades in over ${seconds(patch.audioFadeIn)}`);
      if (typeof patch.audioFadeOut === "number" && patch.audioFadeOut > 0) lines.push(`Sound fades out over ${seconds(patch.audioFadeOut)}`);
      if (patch.freezeFrame === true) lines.push("Freeze frame");
      if (patch.reverse === true) lines.push("Reversed");
      if (Array.isArray(patch.speedKeyframes) && patch.speedKeyframes.length > 0) {
        const sp = (patch.speedKeyframes as { speed?: unknown }[]).map(k => k?.speed).filter((s): s is number => typeof s === "number");
        if (sp.length >= 2) {
          const lo = Math.round(Math.min(...sp) * 100) / 100;
          const hi = Math.round(Math.max(...sp) * 100) / 100;
          lines.push(lo !== hi ? `Speed ramp ${lo}× – ${hi}×` : `${lo}× speed`);
        } else if (sp.length === 1) {
          lines.push(`${Math.round(sp[0]! * 100) / 100}× speed`);
        }
      } else if (typeof patch.speed === "number") {
        lines.push(`${Math.round(patch.speed * 100) / 100}× speed`);
      }
      if (typeof patch.blendMode === "string" && patch.blendMode !== "normal") {
        lines.push(`${patch.blendMode[0]!.toUpperCase()}${patch.blendMode.slice(1)} blend`);
      }
      if (typeof patch.text === "string") lines.push(quote(patch.text));
      // A transition edit's own was looked for above, by its join: this clip only has to touch the stretch.
      if (edit.kind !== "transition" && patch.transitionIn && typeof patch.transitionIn === "object") lines.push(transitionWords(patch.transitionIn as Partial<Transition>));
      if (typeof patch.opacity === "number") lines.push(`${name ? `${name} at ` : ""}${percent(patch.opacity)} opacity`);
      if (typeof patch.videoFadeIn === "number" && patch.videoFadeIn > 0) lines.push(`Fades in over ${seconds(patch.videoFadeIn)}`);
      if (typeof patch.videoFadeOut === "number" && patch.videoFadeOut > 0) lines.push(`Fades out over ${seconds(patch.videoFadeOut)}`);
      return lines;
    }
    if (op.op === "updateTrack") {
      const patch = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
      const track = typeof op.trackId === "string" ? trackOf.get(op.trackId) : undefined;
      if (patch.muted === true) return [`Muted ${track?.name || "a track"}`];
      if (patch.muted === false) return [`Unmuted ${track?.name || "a track"}`];
      if ("effects" in patch) {
        const eff = Array.isArray(patch.effects) ? patch.effects : [];
        return [eff.length ? `Track effects on ${track?.name || "a track"}` : `Cleared effects on ${track?.name || "a track"}`];
      }
    }
    if (op.op === "setTimeline") {
      const patch = op.patch && typeof op.patch === "object" ? op.patch as Record<string, unknown> : {};
      if ("audioEffects" in patch) {
        const eff = Array.isArray(patch.audioEffects) ? patch.audioEffects : [];
        return [eff.length ? "Master audio mix effects" : "Cleared master audio effects"];
      }
    }
    return [];
  };

  if (edit.kind === "split") {
    // A split edit says only how far each join's sound moved: the copy it handed to a dialogue track and the silenced
    // picture are how it did it, not what it did. A sound whose split was taken off says so only when nothing moved.
    let straight = false;
    const lines = [...new Set(ops.flatMap((op, step) => {
      const clip = op.op === "addClip" ? op.clip as Clip | undefined : undefined;
      const record = clip ? (clip as { splitEdit?: unknown }).splitEdit
        : op.op === "updateClip" && op.patch && typeof op.patch === "object" ? (op.patch as { splitEdit?: unknown }).splitEdit : undefined;
      if (record === undefined || !(clip ? added(clip, step) : changed(op.clipId))) return [];
      if (record === null) { straight = true; return []; }
      return typeof record === "object" ? splitEditWords(record as { leads?: number; trails?: number }, fps) : [];
    }))];
    if (!lines.length) return straight ? "Sound cuts with the picture" : undefined;
    return lines.length > 2 ? `${lines.slice(0, 2).join(" · ")} · ${lines.length - 2} more` : lines.join(" · ");
  }
  const lines = [...new Set(ops.flatMap(said).filter((line): line is string => !!line))];
  if (!lines.length) return;
  // Two say most edits whole. A change of many steps (a run of captions) names its first two and counts the rest.
  const shown = lines.slice(0, 2).join(" · ");
  return lines.length > 2 ? `${shown} · ${lines.length - 2} more` : shown;
}

type Comparison = { before: string; after: string; addedOnly?: true };

function speedLabel(clip: MediaClip) {
  if (clip.freezeFrame) return "Freeze frame";
  const speeds = clip.speedKeyframes?.map(k => k.speed) ?? [];
  const rate = (value: number) => `${Math.round(value * 100) / 100}×`;
  const low = speeds.length ? Math.min(...speeds) : clip.speed ?? 1;
  const high = speeds.length ? Math.max(...speeds) : low;
  const speed = low === high ? rate(low) : `${rate(low)} – ${rate(high)}`;
  return `${speed} speed${clip.reverse ? ", reversed" : ""}`;
}

function scaleLabel(clip: MediaClip) {
  const scales = clip.keyframes?.flatMap(k => k.transform?.scale === undefined ? [] : [percent(k.transform.scale)]) ?? [];
  if (scales.length > 1 && scales[0] !== scales.at(-1)) return `Scale ${scales[0]} → ${scales.at(-1)}`;
  if (scales.some(scale => scale !== scales[0])) return `Scale ${scales[0]} → ${scales.find(scale => scale !== scales[0])} → ${scales.at(-1)}`;
  return `Scale ${scales[0] ?? percent(clip.transform?.scale ?? 1)}`;
}

function positionLabel(clip: MediaClip) {
  const { x = 0, y = 0 } = clip.transform ?? {};
  const horizontal = roundedPercent(x) && `${percent(Math.abs(x))} ${x < 0 ? "left" : "right"}`;
  const vertical = roundedPercent(y) && `${percent(Math.abs(y))} ${y < 0 ? "up" : "down"}`;
  return [horizontal, vertical].filter(Boolean).join(", ") || "Centered";
}

function levelLabel(clip: MediaClip, name: string) {
  const volume = clip.volume ?? 1;
  const level = volume === 0 ? "muted" : levelWords(clip.volumeKeyframes, volume) ?? decibels(20 * Math.log10(volume));
  return `${name} ${level}`;
}

/**
 * Match both sides to the same clip and setting. A saved patch supplies the new value even if another edit
 * has changed it again since. With no trustworthy pair the card uses its one-sided description instead.
 */
export function editComparison(change: Partial<Change> | undefined, edit: DetailEdit,
  { timeline, before, writtenOn, media, fps }: EditDetailContext): Comparison | undefined {
  const kind = edit.kind;
  if (!change || !kind || kind === "cut" || kind === "other") return;
  const ops = (change.ops ?? []) as TimelineOp[];
  const { saved, others } = asSaved(change, edit, timeline);
  const { mediaName, rangeOf, near } = detailContext(saved.range, media, others);
  // An edit whose own place isn't known is matched as it is listed, with the clips where the save was applied.
  const timed = saved === edit ? [] : ops;
  const leftAt = placesLeft(timed, [writtenOn, before].find(t => t?.version === change.fromVersion));
  const matches = (clip: Clip) => {
    const range = leftAt.get(clip.id) ?? rangeOf(clip);
    return kind === "transition" ? !!range && offJoin(saved, range.start) <= SLACK : near(range);
  };
  const previous = new Map<string, Clip>();
  const tracks = new Map<string, string>();
  const clipTracks = new Map<string, string>();
  for (const track of timeline?.tracks ?? []) tracks.set(track.id, track.kind);
  // A save that landed first can have moved the clips from where the steps have them.
  const written = new Map(timed.length ? writtenOn?.tracks.flatMap(t => t.clips.map(clip => [clip.id, clip.timelineIn] as const)) : []);
  for (const track of before?.tracks ?? []) {
    tracks.set(track.id, track.kind);
    for (const clip of track.clips) {
      previous.set(clip.id, shiftClip(clip, (written.get(clip.id) ?? clip.timelineIn) - clip.timelineIn));
      clipTracks.set(clip.id, track.id);
    }
  }
  const changes = new Map<string, Clip | undefined>();
  const updates: Comparison[] = [];
  const pair = (a?: string, b?: string) => { if (a && b && a !== b) updates.push({ before: a, after: b }); };

  const add = (clip: Clip, trackId: string) => {
    if (!clip?.id) return;
    changes.set(clip.id, clip);
    clipTracks.set(clip.id, trackId);
  };
  if (!before && ops.some(op => op.op === "removeClip" || op.op === "removeTrack")) return;
  if (!ops.length) {
    // A whole-timeline save has no patch. Only compare its own saved version, never a later working copy.
    const version = change.appliedVersion ?? change.toVersion;
    if (!before || !timeline || (version && timeline.version !== version)) return;
    for (const track of timeline.tracks) for (const clip of track.clips) add(clip, track.id);
    for (const id of previous.keys()) if (!changes.has(id)) changes.set(id, undefined);
  }
  for (const op of ops) {
    if (op.op === "addTrack" && op.track) {
      tracks.set(op.track.id, op.track.kind);
      for (const clip of op.track.clips ?? []) add(clip, op.track.id);
    }
    if (op.op === "addClip") add(op.clip, op.trackId);
    if (op.op === "removeClip") changes.set(op.clipId, undefined);
    if (op.op === "removeTrack") for (const clip of before?.tracks.find(t => t.id === op.trackId)?.clips ?? []) changes.set(clip.id, undefined);
    // Punch-ins often split out a new, short clip before changing just its framing.
    if (op.op === "splitClip" && op.newClipId && !changes.has(op.clipId)) {
      const base = previous.get(op.clipId);
      if (base && op.at > base.timelineIn && op.at < clipRange(base).end) {
        const [left, right] = splitClip(base, op.at, op.newClipId);
        previous.set(left.id, left);
        previous.set(right.id, right);
      }
    }
    if (op.op === "moveClip" || op.op === "updateClip") {
      const clip = changes.get(op.clipId) ?? previous.get(op.clipId);
      if (clip) changes.set(clip.id, op.op === "moveClip" ? shiftClip(clip, op.timelineIn - clip.timelineIn) : { ...clip, ...op.patch });
    }
    if (op.op === "updateTrack" && kind === "audio" && typeof op.patch?.muted === "boolean") {
      const track = before?.tracks.find(t => t.id === op.trackId);
      if (track) pair(`${track.name} ${track.muted ? "muted" : "unmuted"}`, `${track.name} ${op.patch.muted ? "muted" : "unmuted"}`);
    }
  }

  const added: string[] = [], removed: string[] = [];
  const placement = (clip: Clip) => {
    if (kind === "text") return clip.kind === "caption" ? quote(clip.text) : undefined;
    if (clip.kind === "caption") return;
    const trackKind = tracks.get(clipTracks.get(clip.id) ?? "");
    if (trackKind && trackKind !== (kind === "audio" ? "audio" : "video")) return;
    if (kind === "graphic") return edit.label?.trim() || mediaName(clip);
    if (kind === "overlay" && clip.kind === "color") return "A color card";
    if (["insert", "restore", "overlay", "broll", "audio"].includes(kind)) return mediaName(clip);
  };
  for (const [id, after] of changes) {
    const old = previous.get(id);
    const here = after ?? old;
    if (!here || !matches(here)) continue;
    if (!old || !after) {
      const name = placement(here);
      if (name) (old ? removed : added).push(name);
      continue;
    }
    if (kind === "move") {
      const times = [old.timelineIn, after.timelineIn];
      pair(`At ${distinctClock(old.timelineIn, times)}`, `At ${distinctClock(after.timelineIn, times)}`);
    }
    if (kind === "text" && old.kind === "caption" && after.kind === "caption") pair(quote(old.text), quote(after.text));
    if (old.kind !== "media" || after.kind !== "media") continue;
    const compare = (label: (c: MediaClip) => string) => pair(label(old), label(after));
    if (kind === "zoom" || kind === "reframe") {
      compare(scaleLabel);
      if (kind === "reframe" && ![old, after].some(c => c.keyframes?.some(k => k.transform?.x !== undefined || k.transform?.y !== undefined))) compare(positionLabel);
      compare(c => `Rotation ${degrees(c.transform?.rotation ?? 0)}`);
      compare(c => c.mask ? maskWords(c.mask, !!c.keyframes?.some(k => k.mask)) : "No mask");
    }
    if (kind === "speed") compare(speedLabel);
    if (kind === "transition") compare(c => c.transitionIn ? transitionWords(c.transitionIn) ?? "" : "Straight cut");
    if (kind === "split") compare(c => splitEditWords(c.splitEdit, fps).join(" · ") || "Sound cuts with the picture");
    if (kind === "audio" || kind === "dip") compare(c => levelLabel(c, mediaName(old) ?? "Sound"));
    if (kind === "voice" || kind === "audio") compare(c => {
      const mix = voiceWords(c.effects);
      return mix === undefined ? "Voice cleanup off" : `Voice cleanup ${mix || "on"}`;
    });
    if (kind === "overlay") compare(c => `${percent(c.opacity ?? 1)} opacity`);
    if (old.mediaId !== after.mediaId && ["insert", "restore", "broll", "graphic", "overlay", "audio"].includes(kind)) pair(mediaName(old), mediaName(after));
  }

  const summarize = (lines: string[]) => {
    const unique = [...new Set(lines)];
    return unique.slice(0, 2).join(" · ") + (unique.length > 2 ? ` · ${unique.length - 2} more` : "");
  };
  // Adding new footage needs no extra line saying it was absent. Replacements and setting changes still show both sides.
  const addedOnly = added.length > 0 && !removed.length && !updates.length;
  if (added.length || removed.length) {
    const missing = kind === "text" ? (added.length + removed.length > 1 ? "Without these captions" : "Without this caption") : kind === "graphic" ? "Without this graphic"
      : kind === "overlay" ? "Without this overlay" : kind === "broll" ? "Without this B-roll" : "Without this clip";
    pair(summarize(removed) || missing, summarize(added) || missing);
  }
  if (!updates.length) return;
  const was = summarize(updates.map(s => s.before)), now = summarize(updates.map(s => s.after));
  return was !== now ? { before: was, after: now, ...(addedOnly && { addedOnly: true }) } : undefined;
}
