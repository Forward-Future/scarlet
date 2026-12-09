/**
 * Where each transition plays, plus the shared catalog of built-in transition styles and plain-English naming helpers.
 * A clip's `transitionIn` says how the picture moves from the clip before it on its track.
 *
 * Both clips stay as they are, sound and all; the transition adds what it needs around the join:
 * - a dip fades the outgoing picture to a colour over the half before the join and the incoming one from it after;
 * - light leaks, film burns and alpha/screen overlay packs use handles when available for a smooth overlap, and still
 *   play cleanly across the join without spare handles;
 * - the others play both pictures at once across the join, so each clip shows a little more of its own footage there
 *   (the incoming clip's lead-in before the join, the outgoing clip's run-on after it) as a picture-only layer, and
 *   the two move or fade over each other.
 * A transition can only use footage the sources have, so with less than half its length either side it runs shorter
 * there, and with almost none it stays a straight cut. `joins` says what each join got, for the tool to report.
 */
import { firstIndexBy } from "./intervals.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";
import { clipEnd, pictureOrder, JOIN_SLACK, meets, sourceAt, sourceToTimeline } from "./time.js";
import type {
  Clip, ColorClip, MediaClip, Timeline, Transition, TransitionDirection, TransitionPackMode, TransitionType,
} from "./timelineSchema.js";

export type TransitionCategory = "motion" | "smooth" | "light";

export interface BuiltinTransitionInfo {
  id: Exclude<TransitionType, "pack">;
  name: string;
  category: TransitionCategory;
  defaultDuration: number;
  defaultDirection?: TransitionDirection;
  supportsDirection?: boolean;
  supportsColor?: boolean;
  description: string;
  aliases: readonly string[];
}

/** Shared catalog of Scarlet's built-in transitions: UI preview, MCP tools, cards, and export all read from here. */
export const BUILTIN_TRANSITIONS: readonly BuiltinTransitionInfo[] = [
  {
    id: "whip",
    name: "Whip pan",
    category: "motion",
    defaultDuration: 0.3,
    defaultDirection: "left",
    supportsDirection: true,
    description: "Fast directional push with speed-matched motion blur.",
    aliases: ["whip", "whip pan", "whip-pan", "swish pan"],
  },
  {
    id: "zoom",
    name: "Smooth zoom",
    category: "motion",
    defaultDuration: 0.4,
    defaultDirection: "in",
    supportsDirection: true,
    description: "Optical zoom punch-through with radial blur and mirrored edges.",
    aliases: ["zoom", "smooth zoom", "zoom in", "zoom out", "zoom blur", "crash zoom"],
  },
  {
    id: "dissolve",
    name: "Dissolve",
    category: "smooth",
    defaultDuration: 0.5,
    description: "Color-accurate blend from one shot into the next.",
    aliases: ["dissolve", "cross dissolve", "crossfade", "cross fade", "fade"],
  },
  {
    id: "blur",
    name: "Blur dissolve",
    category: "smooth",
    defaultDuration: 0.4,
    description: "Soft optical defocus ramp across the cut.",
    aliases: ["blur", "blur dissolve", "defocus", "gaussian dissolve", "focus blur"],
  },
  {
    id: "light",
    name: "Light leak",
    category: "light",
    defaultDuration: 0.5,
    description: "Warm organic exposure bloom sweeping over the cut.",
    aliases: ["light", "light leak", "flare", "lens flare", "glow", "flash"],
  },
  {
    id: "burn",
    name: "Film burn",
    category: "light",
    defaultDuration: 0.5,
    description: "Amber-red analog flash sweep between shots.",
    aliases: ["burn", "film burn", "analog burn", "burn flash"],
  },
  {
    id: "push",
    name: "Push",
    category: "motion",
    defaultDuration: 0.4,
    defaultDirection: "left",
    supportsDirection: true,
    description: "Slides the old shot out as the new shot pushes in.",
    aliases: ["push", "swipe"],
  },
  {
    id: "slide",
    name: "Slide",
    category: "motion",
    defaultDuration: 0.4,
    defaultDirection: "left",
    supportsDirection: true,
    description: "New shot glides smoothly over the held previous shot.",
    aliases: ["slide", "cover"],
  },
  {
    id: "dip",
    name: "Dip to black",
    category: "smooth",
    defaultDuration: 0.6,
    supportsColor: true,
    description: "Smooth fade through black or any color you name.",
    aliases: ["dip", "dip to black", "dip to white", "dip to color", "fade to black", "fade through black"],
  },
  {
    id: "wipe",
    name: "Diagonal wipe",
    category: "motion",
    defaultDuration: 0.4,
    defaultDirection: "left",
    supportsDirection: true,
    description: "Angled soft-feathered reveal sweeping across the cut.",
    aliases: ["wipe", "diagonal wipe", "linear wipe", "edge wipe"],
  },
  {
    id: "spin",
    name: "Whip spin",
    category: "motion",
    defaultDuration: 0.35,
    defaultDirection: "left",
    supportsDirection: true,
    description: "Fast rotational whip with blur and reflected edges.",
    aliases: ["spin", "whip spin", "swirl", "rotate"],
  },
];

const BUILTIN_BY_ID = new Map(BUILTIN_TRANSITIONS.map(t => [t.id, t]));

/** Friendly colour word for Dip transitions ("black", "white", or the hex colour). */
export function dipColorWord(color: string | undefined): string | undefined {
  if (!color) return "black";
  const c = color.trim().toLowerCase();
  if (c === "black" || c === "#000" || c === "#000000" || c === "#000000ff") return "black";
  if (c === "white" || c === "#fff" || c === "#ffffff" || c === "#ffffffff") return "white";
  return color.trim();
}

/** Short human name for a transition, suitable for row tags, badges, and tooltips (e.g. "Whip pan", "Dip to white", "Ink sweep"). */
export function transitionKindLabel(t: Partial<Transition> | undefined): string | undefined {
  if (!t?.type) return undefined;
  if (t.type === "pack") return t.packName?.trim() || "Custom transition";
  if (t.type === "dip") {
    const color = dipColorWord(t.color);
    return color ? `Dip to ${color}` : "Dip";
  }
  return BUILTIN_BY_ID.get(t.type)?.name ?? (t.type[0]!.toUpperCase() + t.type.slice(1));
}

/** Detailed plain-English description of a transition for edit cards and hover tooltips (e.g. "Whip pan left, 0.3 s"). */
export function transitionDetailLabel(t: Partial<Transition> | undefined, separator: ", " | " · " = ", "): string | undefined {
  if (!t?.type) return undefined;
  const base = transitionKindLabel(t)!;
  let way = "";
  if (t.type === "push" || t.type === "slide" || t.type === "whip" || t.type === "wipe") {
    way = ` ${t.direction && t.direction !== "in" && t.direction !== "out" ? t.direction : "left"}`;
  } else if (t.type === "spin") {
    way = ` ${t.direction === "right" ? "right" : "left"}`;
  } else if (t.type === "zoom") {
    way = ` ${t.direction === "out" ? "out" : "in"}`;
  }
  if (typeof t.duration === "number") {
    const secs = `${Math.round(t.duration * 10) / 10} s`;
    return `${base}${way}${separator}${secs}`;
  }
  return `${base}${way}`;
}

/** Default duration (seconds) for a built-in transition type. */
export function defaultTransitionDuration(type: TransitionType): number {
  if (type === "pack") return 0.5;
  return BUILTIN_BY_ID.get(type)?.defaultDuration ?? 0.5;
}

/** A clip's movement across one transition, in timeline seconds. */
export interface TransitionMotion {
  start: number;
  end: number;
  type: TransitionType;
  direction: TransitionDirection;
  color: string;
  packId?: string;
  packMode?: TransitionPackMode;
  /** `out` is the picture leaving, `in` the one arriving. */
  role: "out" | "in";
  /**
   * The pictures change at a straight cut under the join's overlay: neither clip has footage to lay under the other,
   * so neither fades. Only the overlay plays across the join.
   */
  hardCut?: true;
}

/** What one join got. */
export interface TransitionJoin {
  /** The incoming clip. */
  clipId: string;
  /** The clip ending at the join, when there is one. */
  outgoingClipId?: string;
  trackId: string;
  /** The join, in timeline seconds. */
  at: number;
  transition: Transition;
  /** The span it plays over; equal start and end when it was left a straight cut. */
  start: number;
  end: number;
  /** Why it is shorter than asked, or why it isn't there. */
  note?: string;
}

export interface TransitionPlan {
  /** The timeline with each transition's picture-only layers in place. The same object when there is no transition. */
  timeline: Timeline;
  /** Each clip's movement, by clip id (layers included). */
  motions: Map<string, TransitionMotion[]>;
  /** The layers added for transitions: picture only. */
  layers: Set<string>;
  joins: TransitionJoin[];
}

/** Suffixes of the layers a transition adds. Clip ids never contain them. */
export const LEAD_IN = "~transition-in";
export const RUN_ON = "~transition-out";

const seconds = (n: number) => `${Math.round(n * 100) / 100} s`;

type TransitionSource = { kind: string; duration?: number };

/** How much footage a clip has before its first frame and after its last, in timeline seconds. A colour has no end. */
function footage(clip: MediaClip | ColorClip, asset: TransitionSource | undefined) {
  if (clip.kind === "color") return { before: Infinity, after: Infinity };
  if (!asset || asset.kind === "image" || (asset.kind === "graphic" && !asset.duration)) return { before: Infinity, after: Infinity };
  // A freeze frame holds one frame of its footage for any length.
  if (clip.freezeFrame) return { before: Infinity, after: Infinity };
  const speed = clip.speed || 1;
  if (!clip.reverse && !clip.speedKeyframes?.length) {
    return { before: clip.sourceIn / speed, after: asset.duration ? Math.max(0, asset.duration - clip.sourceOut) / speed : 0 };
  }
  // Played backward, what plays before a clip's first frame follows `sourceOut` in the recording and what plays after its
  // last precedes `sourceIn`; ramped, its seconds are counted along its own speeds. Both are read where the recording's
  // own first and last frames would play.
  const first = sourceToTimeline(clip, 0);
  const last = asset.duration ? sourceToTimeline(clip, asset.duration) : undefined;
  const [lead, run] = clip.reverse ? [last, first] : [first, last];
  return {
    before: lead === undefined ? 0 : Math.max(0, clip.timelineIn - lead),
    after: run === undefined ? 0 : Math.max(0, run - clipEnd(clip)),
  };
}

/** A picture-only copy of `clip` from `start` for `length` timeline seconds, `offset` seconds after the clip's own start. */
function layer(clip: MediaClip | ColorClip, id: string, start: number, length: number, offset: number): MediaClip | ColorClip {
  if (clip.kind === "color") return { ...clip, id, timelineIn: start, timelineOut: start + length, label: undefined };
  const speed = clip.speed || 1;
  let sourceIn = Math.max(0, clip.sourceIn + offset * speed);
  let sourceOut = sourceIn + length * speed;
  if (clip.freezeFrame) {
    // The held frame is the one at `sourceIn`, and the layer holds it too.
    sourceIn = clip.sourceIn;
    sourceOut = sourceIn + length * speed;
  } else if (clip.reverse || clip.speedKeyframes?.length) {
    // Backward or ramped, the layer's footage is where the clip's own clock puts its two ends, so it carries on the
    // clip's motion: flat forward arithmetic would take the footage from the wrong side or at the wrong speed.
    const from = sourceAt(clip, clip.timelineIn + offset), to = sourceAt(clip, clip.timelineIn + offset + length);
    sourceIn = Math.max(0, Math.min(from, to));
    sourceOut = Math.max(from, to);
  }
  return {
    ...clip, id, timelineIn: start, sourceIn, sourceOut, label: undefined,
    volume: 0, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, transitionIn: undefined,
    // Keyframes are in the clip's own time, which the layer starts `offset` seconds into.
    keyframes: clip.keyframes?.map(k => ({ ...k, time: k.time - offset })),
    ...(clip.sphericalCamera && { sphericalCamera: shiftSphericalCamera(clip.sphericalCamera, -offset) }),
    ...(clip.speedKeyframes && { speedKeyframes: clip.speedKeyframes.map(k => ({ ...k, time: k.time - offset })) }),
  };
}

/** True when this transition can overlay across the cut even if clips have no spare source handles. */
function worksWithoutHandles(t: Transition): boolean {
  return t.type === "light" || t.type === "burn" || (t.type === "pack" && (t.packMode === "alpha" || t.packMode === "screen"));
}

export function planTransitions(timeline: Timeline, media: ReadonlyMap<string, TransitionSource>, fps: number): TransitionPlan {
  const motions = new Map<string, TransitionMotion[]>();
  const layers = new Set<string>();
  const joins: TransitionJoin[] = [];
  const move = (id: string, m: TransitionMotion) => motions.set(id, [...motions.get(id) ?? [], m]);
  let changed = false;
  const tracks = timeline.tracks.map(track => {
    if (track.kind !== "video" || !track.clips.some(c => c.kind === "media" && c.transitionIn && c.enabled !== false)) return track;
    const before = new Map<string, Clip>();
    const after = new Map<string, Clip>();
    const clips = pictureOrder(track.clips).filter(c => c.enabled !== false);
    // The clip a transition moves from is the picture that ends at its join, wherever it is stored: footage or a colour.
    const pictures = clips.map((c, i) => ({ c, i, end: clipEnd(c) })).filter(p => p.c.kind !== "caption").sort((a, b) => a.end - b.end);
    const endingAt = (at: number, clip: Clip) => {
      const lo = firstIndexBy(pictures, p => p.end >= at - JOIN_SLACK);
      let found: { c: Clip; i: number } | undefined;
      for (let k = lo; k < pictures.length && meets(pictures[k]!.end, at); k++) {
        const p = pictures[k]!;
        // Of two that end there, the one drawn on top, which is the one seen.
        if (p.c !== clip && p.c.timelineIn < at - JOIN_SLACK && (!found || p.i > found.i)) found = p;
      }
      return found?.c as MediaClip | ColorClip | undefined;
    };
    for (const clip of clips) {
      if (clip.kind !== "media" || !clip.transitionIn) continue;
      const t = clip.transitionIn;
      const at = clip.timelineIn;
      const color = t.color ?? "#000000";
      const direction: TransitionDirection = t.direction ?? (t.type === "zoom" ? "in" : "left");
      const packMeta = t.type === "pack" ? { packId: t.packId, packMode: t.packMode ?? ("alpha" as const) } : {};
      const outgoing = endingAt(at, clip);
      const join = { clipId: clip.id, ...(outgoing && { outgoingClipId: outgoing.id }), trackId: track.id, at, transition: t };
      const half = t.duration / 2;
      if (t.type === "dip") {
        // A dip needs no footage beyond the clips: each half fades within its own clip.
        const down = outgoing ? Math.min(half, at - outgoing.timelineIn) : 0;
        const up = Math.min(half, clipEnd(clip) - at);
        if (outgoing && down > 0) move(outgoing.id, { start: at - down, end: at, type: "dip", direction, color, role: "out" });
        if (up > 0) move(clip.id, { start: at, end: at + up, type: "dip", direction, color, role: "in" });
        joins.push({ ...join, start: at - down, end: at + up,
          note: !outgoing ? "Nothing comes before it on its track, so it only fades up from the color." :
            down + up < t.duration - 1e-6 ? `A clip either side is shorter than half the dip, so it runs ${seconds(down + up)}.` : undefined });
        continue;
      }
      if (!outgoing) {
        joins.push({ ...join, start: at, end: at, note: "Nothing comes before it on its track to move from, so it stays a straight cut." });
        continue;
      }
      const incoming = footage(clip, media.get(clip.mediaId));
      const leaving = footage(outgoing, outgoing.kind === "media" ? media.get(outgoing.mediaId) : undefined);
      // The incoming picture starts early by its own lead-in, the outgoing one runs on with its own footage.
      const lead = Math.max(0, Math.min(half, incoming.before, at - outgoing.timelineIn));
      const run = Math.max(0, Math.min(half, leaving.after, clipEnd(clip) - at));
      if (lead + run < 2 / fps) {
        if (worksWithoutHandles(t)) {
          // Overlay-based transitions (light leak, film burn, transparent/screen packs) can still play cleanly across the join.
          const down = Math.min(half, at - outgoing.timelineIn);
          const up = Math.min(half, clipEnd(clip) - at);
          const start = at - down, end = at + up;
          if (down + up >= 2 / fps) {
            // Nothing lies under either picture here, so a fade would show the background at the cut: both stay whole.
            move(outgoing.id, { start, end, type: t.type, direction, color, ...packMeta, role: "out", hardCut: true });
            move(clip.id, { start, end, type: t.type, direction, color, ...packMeta, role: "in", hardCut: true });
            joins.push({ ...join, start, end,
              note: down + up < t.duration - 1e-6 ? `A clip either side is shorter than half the transition, so it runs ${seconds(down + up)}.` : undefined });
            continue;
          }
        }
        joins.push({ ...join, start: at, end: at, note: "Neither clip has footage to spare at this join, so it stays a straight cut." });
        continue;
      }
      const start = at - lead, end = at + run;
      if (lead > 0) {
        const pre = layer(clip, clip.id + LEAD_IN, start, lead, -lead);
        before.set(clip.id, pre);
        layers.add(pre.id);
        move(pre.id, { start, end, type: t.type, direction, color, ...packMeta, role: "in" });
      }
      if (run > 0) {
        const post = layer(outgoing, outgoing.id + RUN_ON, at, run, at - outgoing.timelineIn);
        after.set(outgoing.id, post);
        layers.add(post.id);
        move(post.id, { start, end, type: t.type, direction, color, ...packMeta, role: "out" });
      }
      move(outgoing.id, { start, end, type: t.type, direction, color, ...packMeta, role: "out" });
      move(clip.id, { start, end, type: t.type, direction, color, ...packMeta, role: "in" });
      const short = lead + run < t.duration - 1e-6;
      joins.push({ ...join, start, end, note: short
        ? `Only ${seconds(lead)} of the next clip's footage before the join and ${seconds(run)} of the last one's after it, so it runs ${seconds(lead + run)}.`
        : undefined });
    }
    if (!before.size && !after.size) return track;
    changed = true;
    // Bottom first: the outgoing clip, its run-on, then the incoming clip's lead-in and the clip, so the arriving
    // picture is drawn over the leaving one.
    return { ...track, clips: track.clips.flatMap(c => [before.get(c.id), c, after.get(c.id)].filter((x): x is NonNullable<typeof x> => !!x)) };
  });
  return { timeline: changed ? { ...timeline, tracks } : timeline, motions, layers, joins };
}
