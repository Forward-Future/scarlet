import { createHash } from "node:crypto";
import { z } from "zod/v3";
import { Grade, clipEnd, clipsShownAt, type MediaClip, type Timeline } from "@scarlet/timeline";
import type { MediaSession } from "./media-session.js";

/** The subset of the two ordinary tools needed to go from the supplied pictures to a saved look.
 * Keep the full schemas available for masks, references, revisions and other edits. */
export const colorComparisonGuide = [
  'color_analyze {times, detail:"summary", variants:[{name,mediaId,grade,mixes?},…], closeup?, regions?}. One PNG sheet of the current edit and up to three alternatives. times is an array of 1–6 moments in timeline seconds. Summary gives means, extremes and their times. Use detail:"compare" for per-frame readings.',
  'To compare strengths of one grade, give its variant mixes (2–3 distinct 0–1 values instead of grade.mix). Each strength gets its own previewId in order. Three previews total. Each mediaId covers enabled cuts and insets on visible video tracks. Add trackId to limit it, or use clipIds instead of mediaId.',
  'Optional closeup shows a crop from the first moment beside every look. Up to four regions [{name,area,skin?}] measure selected patches across times. For closeup and area use [left,top,right,bottom] in percent.',
  'Fields inside grade are optional. exposure −3…3 stops, warmth/tint −1…1, contrast/saturation 0…3 (1 neutral), shadowRolloff 0…1 fades corrections back to the original near black, mix 0…1. lift/offset/shadows/midtones/highlights are signed RGB triples, gamma/gain RGB triples centered on 1. curves {rgb?,red?,green?,blue?} each take ascending [x,y] pairs in 0…1. hues [{hue,width,saturation?,luminance?,shift?,softness?}] use degrees for hue, half-width and shift.',
  'timeline_propose {grades:[{previewId}], intent:"requested", description, reason} saves that exact preview as one reversible correction. Use a short past-tense description and a plain reason. Use requested only for work the editor asked for, suggestion for an extra idea. For other operations or fields consult the full tool definitions.',
].join("\n");

const id = z.string().min(1);
export const gradeTarget = z.object({
  clipIds: z.array(id).min(1).max(2000).optional().describe("Specific video clips, or use mediaId instead."),
  mediaId: id.optional().describe("All enabled uses of this recording on non-hidden video tracks, including cuts and insets. Other recordings, audio and overlays from other sources stay untouched."),
  trackId: id.optional().describe("Limit mediaId to one video track."),
  grade: Grade.describe("Exposure in stops. Signed RGB triples for lift/offset and tonal bands, gamma/gain centered on [1,1,1]. Curves use ascending [x,y] pairs. Hue and half-width in degrees. Mask boxes [left,top,right,bottom] in source fractions, keys in source seconds. matte shows coverage."),
  replaceGradeIndex: z.number().int().nonnegative().optional().describe("Replace the grade at this zero-based index in each clip's effects. Omit to append."),
}).strict();
type Target = z.infer<typeof gradeTarget> & { layers?: Grade[] };
export const gradeVariant = gradeTarget.partial({ grade: true }).extend({
  name: id.max(64),
  mixes: z.array(z.number().finite().min(0).max(1)).min(2).max(3).optional()
    .describe("Preview this grade at 2–3 distinct absolute mix values in order, instead of grade.mix. At most three previews total."),
  previewId: id.optional().describe("Reuse this preview on its original targets instead of specifying clips or media. Omit grade to check more times, or give a grade to append one correction on top."),
});

/** Equivalent to entering each grade separately. The model supplies every strength and picks the result. */
export function expandGradeVariants(variants: z.infer<typeof gradeVariant>[]) {
  const looks: Omit<z.infer<typeof gradeVariant>, "mixes">[] = [];
  for (const { mixes, ...v } of variants) {
    if (!mixes) looks.push(v);
    else {
      if (!v.grade || v.grade.mix !== undefined) throw new Error("Give mixes alongside a grade without its own mix.");
      if (v.grade.matte) throw new Error("Matte shows selection coverage only. Turn off matte to compare mix values.");
      if (new Set(mixes).size !== mixes.length) throw new Error("Use distinct mix values.");
      for (const mix of mixes) looks.push({ ...v, grade: Grade.parse({ ...v.grade, mix }) });
    }
  }
  if (looks.length > 3) throw new Error("Compare at most three previews in total, counting each mix separately.");
  return looks;
}

/** Expand against one immutable cut, identically for a private preview and an ordinary save. */
export function gradeOps(timeline: Timeline, target: Target) {
  const { clipIds, mediaId, trackId, grade, replaceGradeIndex: at } = target;
  if (!!clipIds === !!mediaId || (trackId && !mediaId)) throw new Error("Choose either clipIds or mediaId (optionally with trackId) for each grade.");
  const clips = new Map<string, MediaClip>();
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || (trackId && track.id !== trackId) || (mediaId && track.hidden)) continue;
    for (const c of track.clips) {
      if (c.kind === "media" && (!mediaId || (c.enabled && c.mediaId === mediaId))) clips.set(c.id, c);
    }
  }
  const ids = clipIds ?? [...clips.keys()];
  if (!ids.length) throw new Error("No enabled uses of that source on a visible video track in this version.");
  if (new Set(ids).size !== ids.length) throw new Error("List each clip only once per variant.");
  return ids.map(clipId => {
    const clip = clips.get(clipId);
    if (!clip) throw new Error("Choose a media clip on a video track in this version of the timeline.");
    const effects = [...clip.effects];
    if (at !== undefined && effects[at]?.type !== "grade") throw new Error("replaceGradeIndex must point to a grade in the clip’s effects.");
    effects[at ?? effects.length] = { type: "grade", params: grade, enabled: true };
    for (const params of target.layers ?? []) effects.push({ type: "grade", params, enabled: true });
    return { op: "updateClip" as const, clipId, patch: { effects } };
  });
}

// A preview is a shortcut to the exact parameters on the cut that was measured. A new session
// can always supply those parameters directly. Never retain frame bytes or a whole timeline here.
const previews = new WeakMap<MediaSession, Map<string, { version: string; target: Target }>>();
export function rememberGrade(session: MediaSession, version: string, { clipIds, mediaId, trackId, grade, replaceGradeIndex, layers }: Target) {
  const target = { clipIds, mediaId, trackId, grade, replaceGradeIndex, layers };
  const key = "grade_" + createHash("sha256").update(JSON.stringify([version, target])).digest("hex").slice(0, 16);
  const stored = previews.get(session) ?? new Map<string, { version: string; target: Target }>();
  previews.set(session, stored);
  stored.delete(key);
  if (stored.size >= 32) stored.delete(stored.keys().next().value!);
  stored.set(key, { version, target });
  return key;
}

function findGrade(session: MediaSession, previewId: string, version?: string) {
  const saved = previews.get(session)?.get(previewId);
  if (!saved) throw new Error("That preview is unavailable in this session. Preview the grade again or supply its grade and targets directly.");
  if (version && version !== saved.version) throw new Error("A grade preview belongs to a different timeline version. Compare on one version before saving.");
  return saved;
}

export function variantTarget(session: MediaSession, version: string, variant: z.infer<typeof gradeVariant>): Target {
  const { previewId, clipIds, mediaId, trackId, grade, replaceGradeIndex } = variant;
  if (!previewId) {
    if (!grade) throw new Error("Supply a grade and its targets, or a previewId to check a previous look.");
    return { clipIds, mediaId, trackId, grade, replaceGradeIndex };
  }
  if (clipIds || mediaId || trackId || replaceGradeIndex !== undefined) throw new Error("A previewId already identifies its targets. Omit clipIds, mediaId, trackId and replaceGradeIndex.");
  const { target } = findGrade(session, previewId, version);
  if (!grade) return target;
  const layers = [...(target.layers ?? []), grade];
  if (layers.length >= 32) throw new Error("A preview can have up to 32 grades. Save the look before adding more.");
  return { ...target, layers };
}

const savedGrade = z.union([z.object({ previewId: id }).strict(), gradeTarget]);
export function proposalGrades(session: MediaSession, grades: Record<string, unknown>[], fromVersion?: string) {
  let version = fromVersion;
  const targets = grades.map(input => {
    const chosen = savedGrade.parse(input);
    if (!("previewId" in chosen)) return chosen;
    const saved = findGrade(session, chosen.previewId, version);
    version = saved.version;
    return saved.target;
  });
  return {
    version,
    expand(timeline: Timeline) {
      if (version && timeline.version !== version) throw new Error("The selected grade was previewed on a different version.");
      const ops = targets.flatMap(t => gradeOps(timeline, t));
      if (new Set(ops.map(o => o.clipId)).size !== ops.length) throw new Error("These grades overlap. Supply one grade per clip or a single effects patch with the full stack.");
      return ops;
    },
  };
}

/** Identity and coverage beside the picture stop a long cut becoming pages of individual clip IDs. */
export function colorCoverage(timeline: Timeline, times: number[]) {
  const at = times.map(time => ({ time, layers: clipsShownAt(timeline, time).flatMap(({ track, clip }) =>
    track.kind === "video" && !track.hidden && clip.kind === "media" && clip.enabled ?
      [{ trackId: track.id, clipId: clip.id, mediaId: clip.mediaId }] : []) }));
  const sampled = new Set(at.flatMap(row => row.layers.map(layer => layer.mediaId)));
  return { at, sources: videoSources(timeline).filter(s => sampled.has(s.mediaId)) };
}

export function videoSources(timeline: Timeline) {
  return timeline.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => {
    const bySource = new Map<string, MediaClip[]>();
    for (const c of t.clips) if (c.kind === "media" && c.enabled) {
      const group = bySource.get(c.mediaId) ?? [];
      group.push(c);
      bySource.set(c.mediaId, group);
    }
    return Array.from(bySource, ([mediaId, clips]) => {
      const first = clips[0]!;
      return { mediaId, trackId: t.id, clips: clips.length, from: Math.min(...clips.map(c => c.timelineIn)), to: Math.max(...clips.map(clipEnd)),
        graded: clips.filter(c => c.effects.some(e => e.enabled && e.type === "grade")).length,
        ...(clips.length === 1 && { clipId: first.id }) };
    });
  });
}
