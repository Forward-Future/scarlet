import { z } from "zod/v3";
import {
  Clip,
  clipDuration,
  clipEnd,
  EFFECT_NAMES,
  MaskKeyframePatch,
  ProposedOp,
  stableStringify,
  type LouderDoubledSound,
  type MaskShape,
  type MediaAsset,
  type MediaClip,
  type Timeline,
} from "@scarlet/timeline";
import { audibleClipsByTrack, audibleMediaClips } from "./analysis.js";
import { clipWordStream } from "./dialogue-join.js";
import { unreadFields } from "./mcp-schema.js";
import { DIP_DEFAULTS } from "./music-dips.js";

/**
 * The audible clip edges a saved timeline cuts at that the version it replaces did not: each start (`in`) and end
 * (`out`) of a clip, in its own recording's seconds. An edge the old version already had is no new cut and is left
 * out. So are the first and last instants of a recording, and an edge where another clip of the recording plays straight
 * on from that second, on its track or another: the halves of a split, or a copy that takes over where one is silenced.
 * Whatever made the edge counts: a ripple, a trimmed or added clip, a whole new timeline. A pass that built its
 * video from added clips skipped every edge check there was, and a revision that trimmed one clip by a frame did too.
 */
export function newClipEdges(before: Timeline | null, next: Timeline, media: ReadonlyArray<Pick<MediaAsset, "id" | "duration" | "audioTrack" | "audioStreams">>):
  Array<{ clipId: string; mediaId: string; stream?: number; side: "in" | "out"; source: number }> {
  const old = before ? audibleMediaClips(before) : [];
  const seen = new Set<string>();
  const edges: ReturnType<typeof newClipEdges> = [];
  const clips = audibleClipsByTrack(next).flat();
  for (const clip of clips) {
    const asset = media.find(m => m.id === clip.mediaId), length = asset?.duration, stream = clipWordStream(clip, asset), ends = clip.timelineIn + clipDuration(clip);
    for (const [side, source] of [["in", clip.sourceIn], ["out", clip.sourceOut]] as const) {
      const key = `${clip.mediaId}/${stream ?? ""}/${side}/${source.toFixed(3)}`;
      if (seen.has(key)) continue;
      if (source < .05 || (length !== undefined && source > length - .05)) continue;
      if (old.some(c => c.mediaId === clip.mediaId && Math.abs((side === "in" ? c.sourceIn : c.sourceOut) - source) < 1e-3)) continue;
      if (clips.some(c => c !== clip && c.mediaId === clip.mediaId && clipWordStream(c, asset) === stream && (side === "out"
        ? Math.abs(c.sourceIn - source) < 1e-3 && Math.abs(c.timelineIn - ends) < 1e-3
        : Math.abs(c.sourceOut - source) < 1e-3 && Math.abs(c.timelineIn + clipDuration(c) - clip.timelineIn) < 1e-3))) continue;
      // Counted once it is a cut: where this clip plays straight on, another clip may still cut at the same second.
      seen.add(key);
      edges.push({ clipId: clip.id, mediaId: clip.mediaId, ...(stream !== undefined && { stream }), side, source });
    }
  }
  return edges;
}

export const DOUBLED_SOUND = "Nothing was saved. Copies of one moment in sync add up in the mix, so that stretch would play louder than the edit started. Make the change named for it, which turns down the copy the edit added or changed, and another when that one alone can't, over that stretch alone and leaves the mix the edit started from everywhere else, and propose the edit again with that change. Pass layeredSound: true instead when the layering is meant.";

export interface StretchedGraphic {
  clipId: string;
  mediaId: string;
  name?: string;
  speed?: number;
  hasSpeedKeyframes?: boolean;
}

function graphicSpeedSignature(clip: MediaClip): string | null {
  if (clip.freezeFrame) return null;
  const speedOff = clip.speed !== undefined && Math.abs(clip.speed - 1) > 1e-3;
  const hasKeyframes = (clip.speedKeyframes?.length ?? 0) > 0;
  if (!speedOff && !hasKeyframes) return null;
  return JSON.stringify([speedOff ? clip.speed : 1, hasKeyframes ? clip.speedKeyframes : null]);
}

/**
 * Rendered motion graphics whose playback speed was newly altered (`speed !== 1` or `speedKeyframes`) compared to
 * `before`. Time-stretching a rendered graphic skips or repeats its frames and makes its animation stutter; re-render
 * at the target duration or trim `sourceIn`/`sourceOut` instead. Reversing at 1× speed plays every frame cleanly and
 * is allowed, and splitting or trimming an already-stretched graphic from `before` does not trigger a refusal, nor does
 * giving a clip that keeps its speed another graphic: a saved shot's card can be slowed by a frame to fill its place, and
 * the card drawn again for it was refused (found in review, 2026-12-15).
 */
export function introducedStretchedGraphics(
  before: Timeline | null,
  next: Timeline,
  media: ReadonlyArray<{ id: string; kind?: string; name?: string }>,
): StretchedGraphic[] {
  const graphics = new Map(media.filter(m => m.kind === "graphic").map(m => [m.id, m] as const));
  if (!graphics.size) return [];
  const priorByMedia = new Map<string, Array<{ start: number; end: number; sig: string }>>(), priorByClip = new Map<string, string>();
  if (before) {
    for (const track of before.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== "media" || !graphics.has(clip.mediaId)) continue;
        const sig = graphicSpeedSignature(clip);
        if (!sig) continue;
        priorByClip.set(clip.id, sig);
        let spans = priorByMedia.get(clip.mediaId);
        if (!spans) priorByMedia.set(clip.mediaId, spans = []);
        spans.push({ start: clip.sourceIn, end: clip.sourceOut, sig });
      }
    }
  }
  const found: StretchedGraphic[] = [];
  for (const track of next.tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== "media") continue;
      const asset = graphics.get(clip.mediaId);
      if (!asset) continue;
      const sig = graphicSpeedSignature(clip);
      if (!sig || priorByClip.get(clip.id) === sig) continue;
      const priorSpans = priorByMedia.get(clip.mediaId);
      if (priorSpans?.some(p => p.sig === sig && clip.sourceIn >= p.start - 1e-3 && clip.sourceOut <= p.end + 1e-3)) continue;
      const speedOff = clip.speed !== undefined && Math.abs(clip.speed - 1) > 1e-3;
      found.push({
        clipId: clip.id,
        mediaId: clip.mediaId,
        ...(asset.name && { name: asset.name }),
        ...(speedOff && { speed: clip.speed }),
        ...((clip.speedKeyframes?.length ?? 0) > 0 && { hasSpeedKeyframes: true }),
      });
    }
  }
  return found;
}

export function stretchedGraphicText(g: StretchedGraphic): string {
  const parts = [
    g.speed !== undefined ? `speed ${+g.speed.toFixed(3)}×` : undefined,
    g.hasSpeedKeyframes ? "speedKeyframes" : undefined,
  ].filter(Boolean);
  return `clip ${g.clipId} (${g.name ?? g.mediaId}) sets ${parts.join(" and ")} on a rendered graphic`;
}

export const STRETCHED_GRAPHIC = "Nothing was saved. Time-stretching a rendered motion graphic skips or repeats its frames and makes its animation stutter. Re-render the graphic with graphic_render at the exact target duration (or trim sourceIn/sourceOut to shorten a steady hold) and place it at speed 1 instead.";

/** The louder stretches a save keeps because the model meant the layering (`layeredSound`), for its result. */
export function layeredSoundFound(doubled: readonly LouderDoubledSound[]) {
  const r = (n: number) => +n.toFixed(3);
  return doubled.slice(0, 20).map(d => ({ mediaId: d.mediaId, clips: d.copies.length ? d.copies : d.clipIds, at: [r(d.overlap.start), r(d.overlap.end)],
    source: [r(d.source.start), r(d.source.end)], level: { before: r(d.level.before), after: r(d.level.after) } }));
}

/**
 * A louder stretch as the refusal names it, with the change that turns down each copy it names there alone: split off
 * just that stretch of it, so what it plays before and after stays as it was.
 */
export function doubledSoundText(d: LouderDoubledSound, next: Timeline): string {
  const clips = new Map(next.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const t = (n: number) => String(+n.toFixed(6));
  const { start: from, end: to } = d.overlap;
  const copies = d.copies.length > 2 ? `${d.copies.slice(0, -1).join(", ")} and ${d.copies.at(-1)} all` : `${d.clipIds[0]} and ${d.clipIds[1]} both`;
  const pair = `clips ${copies} play ${d.mediaId} from ${t(d.source.start)} to ${t(d.source.end)} s, at ${t(from)}–${t(to)} s on the timeline, where their volumes add up to ${t(d.level.after)} and the edit started at ${t(d.level.before)}`;
  const turnDown = ({ clipId, volume: v }: LouderDoubledSound["turnDown"][number]) => {
    const quiet = clips.get(clipId) as MediaClip;
    const volume = t(v);
    // An id for a piece split off it that no clip has yet.
    const fresh = (name: string) => { let id = `${quiet.id}-${name}`; for (let n = 2; clips.has(id); n++) id = `${quiet.id}-${name}-${n}`; return id; };
    const before = quiet.timelineIn < from - 1e-6, after = clipEnd(quiet) > to + 1e-6;
    if (!before && !after) return `${quiet.id} plays only there, so set its volume to ${volume}`;
    if (!before) {
      const rest = fresh("after");
      return `${quiet.id} plays on after that, so splitClip ${quiet.id} at ${t(to)} with newClipId ${rest}, which keeps the part after it as ${rest} with its sound, and set ${quiet.id}'s volume to ${volume}`;
    }
    const louder = fresh("louder");
    if (!after) return `${quiet.id} plays before that as the edit started, so splitClip ${quiet.id} at ${t(from)} with newClipId ${louder}, which keeps the part before it as it was, and set ${louder}'s volume to ${volume}`;
    const rest = fresh("after");
    return `${quiet.id} plays on either side of that, so splitClip ${quiet.id} at ${t(from)} with newClipId ${louder}, then splitClip ${louder} at ${t(to)} with newClipId ${rest}, which keeps the parts either side as they were, and set ${louder}'s volume to ${volume}`;
  };
  // Turned down to 0, the first copy can still leave the stretch louder, as three copies where the base played one:
  // the next is named too, so the fix done as it says is the whole fix.
  return `${pair}: ${d.turnDown.map(turnDown).join("; and ")}`;
}

export const OPS_DOC = `Op types (times in seconds; timeline times are positions in the edit, source times positions in the media file):
- addClip: {"op":"addClip","trackId":"v1","clip":{"id":"clip_x","kind":"media","mediaId":"m1","sourceIn":12.5,"sourceOut":20,"timelineIn":0}} — place a media clip (also kind "caption" {timelineOut,text} or "color" {timelineOut,color}). Clip duration on the timeline = (sourceOut-sourceIn)/speed.
- removeClip: {"op":"removeClip","clipId":"clip_x"} — remove a clip, leaving a gap (rippleDelete closes gaps).
- updateClip: {"op":"updateClip","clipId":"clip_x","patch":{"audioFadeIn":0.066,"audioFadeOut":0.066}} — patch any clip fields (sourceIn/sourceOut, volume, speed, opacity, transform, mask, keyframes, label, enabled, effects, text/style; null clears transitionIn/splitEdit/mask/keyframes).
- sphericalCamera clip field (set in updateClip.patch or addClip.clip): {yaw, pitch, roll?, fov, keyframes?} on media with projection "equirectangular". Projects a flat view before any 2D transform. Angles match media_frame's sphericalCamera. For a move, give keyframes [{time, yaw, pitch, roll?, fov, ease?}] in increasing clip-local timeline seconds measured from the clip's start. Before the first and after the last key the view holds; ease applies leaving each key. Use null in updateClip to clear it.
- moveClip: {"op":"moveClip","clipId":"clip_x","timelineIn":42.0,"trackId":"v2"} — move to a timeline position (and optionally another track).
- atWord is a field of addClip and moveClip, not an op: {"op":"addClip","trackId":"v2","clip":{…},"atWord":{"mediaId":"m1","word":412,"offset":0}} — start the clip when that word of the recording that says it (#index in timeline_transcript) is heard, on the edit the ops before it leave, offset seconds later or, negative, earlier (0 if omitted; your skill says which). Still give timelineIn, where you expect it: a word heard more than once is taken nearest there. atWords returns each clip's time once saved. Only the clip moves: name it in timelineEdits with clipIds, and time any framing from atWords.
- splitClip: {"op":"splitClip","clipId":"clip_x","at":30.0,"newClipId":"clip_y"} — split at a timeline time into two clips.
- rippleDelete: {"op":"rippleDelete","start":30.0,"end":31.2} — remove a timeline range from every track (or "trackIds") and close the gap, trimming or splitting clips across it in sync. Several run in order, each in the times earlier ones leave, snapped inward onto frames (onWholeFrames reports moved ranges). For dialogue, dialogue_apply_cuts places edges in measured quiet.
- restoreCut: {"op":"restoreCut","at":30.0} — restore the cut at \`at\` (fromVersion) across synced tracks.
- adjustCut: {"op":"adjustCut","at":30.0,"deltaStart":0.15,"deltaEnd":-0.1} — move cut edges at \`at\` (or sourceOut/sourceIn); +deltaStart/-deltaEnd restores.
- rippleInsertGap: {"op":"rippleInsertGap","at":30.0,"duration":2.0} — push everything after \`at\` later.
- splitJoin: {"op":"splitJoin","leftClipId":"clip_a","rightClipId":"clip_b","leads":0.25} — J cut (sound leads picture; "trails": L cut; 0: straight). Picture and runtime stay; sound moves to the dialogue track. \`Split joins\` returns voiceIn/voiceOut and words gained/lost.
- addTrack: {"op":"addTrack","track":{"id":"v2","kind":"video","name":"B-roll","clips":[]}} — kinds: video | audio | caption.
- removeTrack: {"op":"removeTrack","trackId":"v2"}
- updateTrack: {"op":"updateTrack","trackId":"a1","patch":{"muted":true,"effects":[...]}} — mute, hide, rename, or track effects.
- addMarker: {"op":"addMarker","marker":{"id":"mk1","time":12.0,"end":24.0,"kind":"todo","text":"Show the agent running a task."}} — timeline note (omit "end" for a point). Each "todo" waits on the editor: name it in \`timelineEdits\` over its span with a short title. Keep \`text\` one plain sentence (no timestamps, durations, tags, arrows or scripts).
- removeMarker: {"op":"removeMarker","markerId":"mk1"}
- updateMarker: {"op":"updateMarker","markerId":"mk1","patch":{"resolved":true}}
- setTimeline: {"op":"setTimeline","patch":{"name":"Short v2","background":"#000000","captionStyle":{"fontSize":0.06},"audioEffects":[{"type":"limiter","params":{"limitDb":-1}}]}} — \`audioEffects\` runs on the final mix.
- duckUnderSpeech: {"op":"duckUnderSpeech","clipId":"music1"} — dips a clip, such as music, under the speech transcribed on the other clips: replaces its volumeKeyframes to go down depthDb over fadeDown s as each line starts and up over fadeUp s after it, rising only in pauses of minGap s or more (if omitted ${DIP_DEFAULTS.depthDb}, ${DIP_DEFAULTS.fadeDown}, ${DIP_DEFAULTS.fadeUp}, ${DIP_DEFAULTS.minGap}; your skill says which); ranges [[start, end], …] in timeline seconds dips under those. musicDips in the result lists the dips and any speech still at full level over it (speechNotUnder).

Clip fields:
- volume is linear gain (1 = unchanged, 0 = mute). Fades (audioFadeIn/Out, videoFadeIn/Out) are seconds. volumeKeyframes: [{time, db, ease}] move a media clip's level over time, db on top of volume, with time in seconds from the clip's start and ease as for keyframes; the level holds the first key's db before it and the last's after it.
- speed plays a video or audio clip faster/slower at pitch (keeps sourceIn/Out, clips after don't move); rendered motion graphics must stay at speed 1 (re-render with graphic_render at the target duration instead). speedKeyframes: [{time, speed (0.1–32), ease}] ramp smoothly; reverse: true plays backward; freezeFrame: true holds sourceIn silently. To speed up a stretch in sync: splitClip each track at both ends, set speed/speedKeyframes on the middle, then rippleDelete from start + new length to old end.
- blendMode (media/color): normal | screen | multiply | overlay | add.
- transform: replaces whole transform. x/y canvas fractions from center, scale 1 fits cropped source, rotation deg CW, cropLeft/Right/Top/Bottom source fractions, cornerRadius 0–0.5, flipX/flipY mirror, borderWidth (0–40) + borderColor, shadow (true or {blur, offsetX, offsetY, opacity, color}). keyframes: [{time, transform?, mask?, ease}] animate x/y/scale/rotation/crops & mask (ease: linear | easeIn/Out/InOut | hold | cubicIn/Out/InOut | expoIn/Out/InOut | [x1,y1,x2,y2]). Animated crop trims edges in place; for full-frame zooms/pans use timeline_framing.
- mask: alpha mask across stacked video tracks (mask:null removes). Shapes: linear {progress 0..1, angle deg}, circle {centerX, centerY, radius 0..2}, rect {x, y, width, height, cornerRadius 0..0.5}; plus feather 0..0.5, invert bool.
- effects: [{type, params, enabled}] (replaces array). Video: spotBlur {left, top, right, bottom (0–1, or x/y/width/height), sigma, mode?, blockSize?, cornerRadius?}, pixelate {blockSize, box?, cornerRadius?}, flip {horizontal?, vertical?}, vignette {amount}, grain {amount}, videoDenoise {amount}, color {exposure (-3..3), brightness (-1..1), contrast/saturation (0..3), gamma (0.1..10), warmth/tint/shadows/highlights/blacks/whites (-1..1), kelvin (1000..40000)}, whiteBalance {warmth, tint, kelvin}, shadowsHighlights {shadows, highlights, blacks, whites}, exposure {exposure, black}, colorBalance {rs/gs/bs/rm/gm/bm/rh/gh/bh or shadows/midtones/highlights [r,g,b], preserveLightness}, grade {see color_analyze}, lut {file (.cube/.3dl), interp, look:true for creative LUTs after Log conversion; see lut_create}, fromLog {curve (S-Log3, S-Log2, S-Log, Apple Log, V-Log, C-Log3, C-Log2, C-Log, N-Log, F-Log2, F-Log, LogC, LogC4, D-Log), gamut (S-Gamut3.Cine, S-Gamut3, V-Gamut, Cinema Gamut, Rec.2020, Rec.709, ARRI Wide Gamut 3/4, D-Gamut; default the curve's usual one)} (converts Log before other effects, automatic for named curves; add for untagged Log, or {enabled:false} to keep flat), blur {sigma}, sharpen {amount}. Audio: denoise {amount dB (default 12), noiseFloor dBFS (~6–10 dB above roomToneDbfs)}, deesser {intensity, max, frequency: each 0–1, never Hz}, declick {window, overlap, threshold}, pan {value -1..1}, reverb {mix, decay, delay ms}, expander {thresholdDb, rangeDb (default -12), ratio, attack ms, release ms}, eq {highpass, lowpass, bands [{frequency, gain, width}]}, compressor {thresholdDb, ratio, attack ms (default 20), release ms (default 250), makeupDb}, limiter {limitDb, attack ms, release ms}, loudnorm {i LUFS (default -14), tp dBTP (default -1), lra}, voiceCleanup {mix 0–1 (default 0.67)} (speech-model noise/room separation; put voiceCleanup on only when the editor asked for it, in their words or in a skill of theirs; never on your own initiative). Left out, a value takes its default; your skill says which.
- A later video track composites on top of an earlier one. A caption clip can carry a title or label.`;

/** Validate a list of ops and return readable errors instead of throwing. */
/**
 * What an effect plays with where the model leaves a value out: the stock skills' defaults, written into the saved
 * effect so the edit keeps sounding as it did when it was made. A renderer's own fallback stays as it was, for effects
 * saved before these defaults.
 */
const EFFECT_DEFAULTS: Record<string, Array<{ names: readonly string[]; value: number }>> = {
  loudnorm: [{ names: ["i", "I", "target"], value: -14 }, { names: ["tp", "TP", "truePeak"], value: -1 }],
  voiceCleanup: [{ names: ["mix", "amount"], value: 0.67 }],
};

function withEffectDefaults<T>(value: T, key?: string, asItWas?: (effect: unknown) => boolean): T {
  if (Array.isArray(value)) {
    if (key !== "effects" && key !== "audioEffects") return value.map(item => withEffectDefaults(item, undefined, asItWas)) as T;
    return value.map(effect => {
      const type = effect && typeof effect === "object" ? (effect as { type?: unknown }).type : undefined;
      const defaults = typeof type === "string" && Object.hasOwn(EFFECT_DEFAULTS, type) ? EFFECT_DEFAULTS[type] : undefined;
      if (!defaults || asItWas?.(effect)) return effect;
      const params = { ...((effect as { params?: Record<string, unknown> }).params ?? {}) };
      for (const { names, value: fallback } of defaults) if (!names.some(name => params[name] !== undefined)) params[names[0]!] = fallback;
      return { ...effect, params };
    }) as T;
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withEffectDefaults(v, k, asItWas)])) as T;
}

/**
 * The same for a whole timeline. An effect the version before has word for word stays as it is: it can be older than these
 * defaults, and an edit somewhere else doesn't change how it sounds.
 */
export function timelineEffectDefaults(timeline: Timeline, before: Timeline | null): Timeline {
  const had = new Set([before?.audioEffects, ...before?.tracks.flatMap(t => [t.effects, ...t.clips.map(c => c.kind === "media" ? c.effects : [])]) ?? []]
    .flatMap(effects => effects ?? []).map(effect => stableStringify(effect)));
  return withEffectDefaults(timeline, undefined, effect => had.has(stableStringify(effect)));
}

/** A release shorter than one cycle of a low voice (ms): the level follows the sound wave itself, which distorts it. */
const FAST_RELEASE_MS = 10;
const RELEASE_EFFECTS: ReadonlySet<unknown> = new Set(["compressor", "expander", "limiter"]);

/**
 * The dynamics effects an edit sets with a release under FAST_RELEASE_MS. A pass wrote a compressor's and a gate's times
 * in seconds (0.15 for 150 ms), and the voice played harsh and crackly through the whole video (2026-12-03). The edit is
 * saved as asked; the model is told.
 */
export function fastReleases(value: unknown, key?: string): Array<{ type: string; release: number }> {
  if (Array.isArray(value)) {
    if (key !== "effects" && key !== "audioEffects") return value.flatMap(item => fastReleases(item));
    return (value as Array<{ type: string; enabled?: boolean; params?: { release?: unknown } } | null>).flatMap(effect => {
      const release = effect?.params?.release;
      return effect && effect.enabled !== false && RELEASE_EFFECTS.has(effect.type) && typeof release === "number" && release < FAST_RELEASE_MS
        ? [{ type: effect.type, release }] : [];
    });
  }
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => fastReleases(v, k));
}

/**
 * Fields the ops give that no op has, each once with its op, such as `addClip clip.muted`: three edits asked for 191
 * added clips to be muted that way, and nothing said the clips would play their sound (2026-12-15 to 12-17).
 */
export function unreadOpFields(given: readonly Record<string, unknown>[], read: readonly ProposedOp[]): string[] {
  return [...new Set(read.flatMap((op, i) => [...unreadFields(given[i], op),
    // A patch is kept as given until it meets its clip, which drops what no clip has.
    ...(op.op === "updateClip" ? Object.keys(op.patch).filter(key => !CLIP_FIELDS.has(key)).map(key => `patch.${key}`) : []),
  ].map(field => `${op.op} ${field}`)))];
}
const CLIP_FIELDS = new Set(Clip.options.flatMap(kind => Object.keys(kind.shape)));

/** What the model reads beside an edit that set one. */
export const FAST_RELEASE = `fastRelease (attack and release are in milliseconds; a release under ${FAST_RELEASE_MS} ms follows the sound wave itself and distorts a voice, so one meant in seconds needs setting again)`;

/** What a clip plays says which kind it is. Both full test edits had a save sent back for leaving the word out (2026-12-15). */
const kindOf = (clip: Record<string, unknown>) => typeof clip.mediaId === "string" ? "media" : typeof clip.text === "string" ? "caption" : typeof clip.color === "string" ? "color" : undefined;

/** The keys each mask shape is drawn from. */
const MASK_KEYS: Record<MaskShape, readonly string[]> = {
  linear: ["shape", "feather", "invert", "progress", "angle"],
  circle: ["shape", "feather", "invert", "progress", "centerX", "centerY", "radius"],
  rect: ["shape", "feather", "invert", "x", "y", "width", "height", "cornerRadius"],
};

/**
 * What an edit gives that changes nothing: an effect of a type Scarlet doesn't have, values written beside an effect's
 * params, and keys a mask isn't drawn from. A camera put in a circle with `type` where `shape` goes is a linear mask that
 * hides nothing, and the save answered as if it were a circle. The edit is saved as asked; the model is told.
 * A mask is read on a picture's clip and in its keyframes alone: one in a transform, on a track or on a caption is dropped
 * whole. `own` is the clip's own mask, for its keyframes: they move its numbers and can't give it another shape.
 */
export function ignoredValues(value: unknown, key?: string, own?: Record<string, unknown>): Array<{ effect: string; keys?: string[] } | { mask: string; keys: string[] }> {
  if (Array.isArray(value)) {
    if (key !== "effects" && key !== "audioEffects") return value.flatMap(item => ignoredValues(item, undefined, own));
    return (value as Array<{ type: string; enabled?: boolean } | null>).flatMap(effect => {
      if (!effect || effect.enabled === false) return [];
      if (!Object.hasOwn(EFFECT_NAMES, effect.type)) return [{ effect: effect.type }];
      const keys = Object.keys(effect).filter(k => !["type", "params", "enabled"].includes(k));
      return keys.length ? [{ effect: effect.type, keys }] : [];
    });
  }
  if (!value || typeof value !== "object") return [];
  const given = value as Record<string, unknown>;
  const plays = given.kind ?? kindOf(given), masked = key === "updateClip" || plays === "media" || plays === "color";
  return Object.entries(given).flatMap(([k, v]) => {
    // A clip's patch doesn't say its kind, so it goes by its op.
    if (k !== "mask") return ignoredValues(v, k === "patch" ? String(given.op) : k, k === "keyframes" ? (given.mask ?? {}) as Record<string, unknown> : undefined);
    if (!v || typeof v !== "object") return [];
    const mask = v as Record<string, unknown>, shape = String(mask.shape ?? "linear");
    const drawn = masked && Object.hasOwn(MASK_KEYS, shape) ? MASK_KEYS[shape as MaskShape] : [];
    const keys = Object.keys(mask).filter(name => own ? !Object.hasOwn(MaskKeyframePatch.shape, name) && mask[name] !== own[name] : !drawn.includes(name));
    return keys.length ? [{ mask: own ? "keyframes" : shape, keys }] : [];
  });
}

/** What the model reads beside an edit that gave some. */
export const IGNORED_VALUES = "ignored (these change nothing: Scarlet has no effect of that type, or doesn't read those keys. An effect's values go in params. A mask's `shape` is linear, circle or rect, set on the clip's own mask)";

function withClipKinds(op: unknown): unknown {
  const named = (clip: unknown) => clip && typeof clip === "object" && (clip as { kind?: unknown }).kind === undefined && kindOf(clip as Record<string, unknown>)
    ? { ...clip, kind: kindOf(clip as Record<string, unknown>) } : clip;
  const { op: does, clip, track } = (op ?? {}) as { op?: unknown; clip?: unknown; track?: { clips?: unknown } };
  if (does === "addClip") return { ...op as object, clip: named(clip) };
  return does === "addTrack" && Array.isArray(track?.clips) ? { ...op as object, track: { ...track, clips: track.clips.map(named) } } : op;
}

export function validateOps(ops: unknown, options?: { preserveEffects?: boolean }): { ok: true; ops: ProposedOp[] } | { ok: false; error: string } {
  if (!Array.isArray(ops)) return { ok: false, error: "ops must be an array of op objects" };
  const parsed = z.array(ProposedOp).safeParse(ops.map(withClipKinds));
  if (parsed.success) return { ok: true, ops: options?.preserveEffects ? parsed.data : withEffectDefaults(parsed.data) };
  const lines = parsed.error.issues.slice(0, 20).map((i) => {
    const idx = typeof i.path[0] === "number" ? i.path[0] : undefined;
    const opName = idx !== undefined ? (ops[idx] as { op?: unknown })?.op : undefined;
    const where = idx !== undefined ? `ops[${idx}]${opName ? ` (${String(opName)})` : ""}` : "ops";
    const field = i.path.slice(1).join(".");
    return `- ${where}${field ? `.${field}` : ""}: ${i.message}`;
  });
  return { ok: false, error: `Invalid ops:\n${lines.join("\n")}\n\n${OPS_DOC}` };
}
