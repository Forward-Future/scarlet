import { graphicEdgeMoves, type PanelExit } from "@scarlet/shared";
import {
  clipEnd,
  makeTimeMap,
  newId,
  timelineDuration,
  timelineToSource,
  type MediaAsset,
  type MediaClip,
  type TimeMap,
  type Timeline,
  type TimelineOp,
  type TranscriptWord,
} from "@scarlet/timeline";
import { audibleMediaClips, round3 } from "./analysis.js";
import { clipFramingKey } from "./framing.js";
import type { MediaSession } from "./media-session.js";
import { timelineWords, type TimelineWord } from "./timeline-perception.js";

type Span = { from: number; to: number };
const reach = 6;
const MAX_MIDS = 6;
const MAX_FRAMES = 12;

function spread<T>(items: T[], limit: number): T[] {
  if (limit <= 0) return [];
  if (items.length <= limit) return items;
  if (limit === 1) return [items[0]!];
  return Array.from({ length: limit }, (_, i) =>
    items[Math.round(i * (items.length - 1) / (limit - 1))]!);
}

/** A demo's midpoint misses a stray shot at the start or end. Keep the batch within timelinePictures' limit. */
export function insertFrames<T extends Span & { kind: MediaAsset["kind"]; cameraEntry?: Span; cameraExit?: Span }>(inserts: T[]) {
  const middles = spread(inserts, MAX_MIDS).map(cue => ({ cue, at: (cue.from + cue.to) / 2 }));
  const videos = inserts.length > MAX_MIDS ? [] : inserts.filter(cue => cue.kind === "video" && cue.to > cue.from);
  const edgePairs = Math.floor((MAX_FRAMES - middles.length) / 2);
  const edges = spread(videos, edgePairs).flatMap(cue => {
    const inside = Math.min(.1, (cue.to - cue.from) / 4);
    return [{ cue, at: cue.from + inside }, { cue, at: cue.to - inside }];
  });
  // Include the camera halfway through each glide, even if the graphic itself missed that moment.
  const sampled = new Set([...middles, ...edges].map(p => p.at));
  const glides = inserts.flatMap(cue => [cue.cameraEntry, cue.cameraExit].flatMap(move => {
    if (!move) return [];
    const at = (move.from + move.to) / 2;
    if (sampled.has(at)) return [];
    sampled.add(at);
    return [{ cue, at }];
  }));
  return [...middles, ...edges, ...spread(glides, MAX_FRAMES - middles.length - edges.length)].sort((a, b) => a.at - b.at);
}

/** What the words around `spans` are read from. Existing transcripts only, once per audible recording: a visual check never starts a transcription. */
export async function spokenAround(tl: Timeline, spans: Span[], read: MediaSession["transcriptWords"]) {
  // Only include the playback modes timelineWords maps. The same recording can appear both
  // normally and reversed on one timeline.
  const tracks = tl.tracks.map(t => ({ ...t, clips: t.clips.filter(c => c.kind === "media" &&
    !c.reverse && !c.freezeFrame && !c.speedKeyframes?.length) }));
  const spoken = { ...tl, tracks };
  const ids = new Set(audibleMediaClips(spoken).filter(c =>
    spans.some(s => c.timelineIn < s.to + reach && clipEnd(c) > s.from - reach)).map(c => c.mediaId));
  const transcripts = new Map<string, TranscriptWord[]>();
  await Promise.all([...ids].map(async id => {
    const words = await read(id, false).catch(() => null);
    if (words?.length) transcripts.set(id, words);
  }));
  return { spoken, transcripts, range: { start: Math.min(...spans.map(s => s.from)) - reach, end: Math.max(...spans.map(s => s.to)) + reach } };
}

export async function visualWords(tl: Timeline, spans: Span[], read: MediaSession["transcriptWords"]) {
  if (!spans.length) return [];
  const { spoken, transcripts, range } = await spokenAround(tl, spans, read);
  return timelineWords(spoken, transcripts, range);
}

/** Transcript evidence at a picture change, on the audible edit's clock. An empty list says nothing about silence. */
export async function framingWords(tl: Timeline, times: number[], read: MediaSession["transcriptWords"]) {
  const words = await visualWords(tl, times.map(from => ({ from, to: from })), read);
  return times.map(at => {
    const nearby = words.filter(w => w.end > at - reach && w.start < at + reach);
    const before = nearby.filter(w => w.end <= at).slice(-3);
    const across = nearby.filter(w => w.start <= at && at < w.end);
    const after = nearby.filter(w => w.start > at).slice(0, 3);
    return [...before, ...across, ...after].sort((a, b) => a.start - b.start)
      .map(({ text, start, end }) => ({ text, start, end }));
  });
}

const text = (words: TimelineWord[]) => words.map(w => w.text).join(" ");
const middle = (w: TimelineWord) => (w.start + w.end) / 2;

/** Keep both edges of long readings. The line just after a card leaves often still belongs to it. */
export function cueWords(words: TimelineWord[], { from, to }: Span) {
  const near = words.filter(w => middle(w) >= from - reach && middle(w) < to + reach);
  const during = near.filter(w => middle(w) >= from && middle(w) < to);
  const before = text(near.filter(w => middle(w) < from).slice(-10));
  const after = text(near.filter(w => middle(w) >= to).slice(0, 16));
  return {
    ...(before && { before }),
    ...(during.length && { during: during.length <= 24 ? text(during) : text(during.slice(0, 12)) + " … " + text(during.slice(-12)) }),
    ...(after && { after }),
  };
}

export function graphicChecks(words: TimelineWord[], start: number, duration: number, times: number[]) {
  const span = { from: start, to: start + duration };
  const samples = times.map(t => {
    const at = start + t;
    return { at: round3(at), words: text(words.filter(w => w.start < at + 1 && w.end > at - 1).slice(0, 12)) };
  });
  return { ...cueWords(words, span), samples };
}

const visible = (tl: Timeline) => tl.tracks.filter(t => t.kind === "video" && !t.hidden)
  .map(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.opacity > 0));

function visibleInserts(tl: Timeline, assets: ReadonlyMap<string, MediaAsset>, layers: MediaClip[][]) {
  const first = layers.findIndex(layer => layer.length);
  if (first < 0) return [];
  const audibleIds = new Set(audibleMediaClips(tl).map(c => c.mediaId));
  const firstClips = layers[first]!;
  const firstHasAudibleVideo = firstClips.some(c => assets.get(c.mediaId)?.kind === "video" && audibleIds.has(c.mediaId));
  const isMainTrackInsert = (c: MediaClip, m: MediaAsset) =>
    m.kind === "graphic" || m.kind === "image"
    || (m.kind === "video" && (Boolean(m.source) || m.provenance?.by === "agent"
      || (firstHasAudibleVideo && !audibleIds.has(c.mediaId) && (c.volume === 0 || m.hasAudio === false))));
  // A second framing of the main camera (or an audible speaker camera layered over a silent screen)
  // is already checked by the framing, inset and cut reports.
  const baseCameras = new Set(firstClips.filter(c => {
    const m = assets.get(c.mediaId);
    return m?.kind === "video" && !isMainTrackInsert(c, m);
  }).map(c => c.mediaId));
  return layers.flatMap((clips, index) => clips.flatMap(c => {
    const m = assets.get(c.mediaId);
    // A shade a saved shot brings holds nothing to compare with the words.
    if (!m || c.shot?.fixed) return [];
    const isInsert = index === first
      ? isMainTrackInsert(c, m)
      : m.kind === "graphic" || m.kind === "image"
        || (m.kind === "video" && !baseCameras.has(c.mediaId)
          && !(!firstHasAudibleVideo && audibleIds.has(c.mediaId) && !m.source && m.provenance?.by !== "agent"));
    return isInsert ? [{ clip: c, asset: m }] : [];
  }));
}

const sameClipContent = (a: MediaClip, b: MediaClip) =>
  a.mediaId === b.mediaId
  && Math.abs(a.sourceIn - b.sourceIn) <= 1e-6
  && Math.abs(a.sourceOut - b.sourceOut) <= 1e-6
  && Math.abs((a.speed ?? 1) - (b.speed ?? 1)) <= 1e-6
  && Math.abs((clipEnd(a) - a.timelineIn) - (clipEnd(b) - b.timelineIn)) <= 1e-6
  && Math.abs((a.opacity ?? 1) - (b.opacity ?? 1)) <= 1e-6
  && (a.blendMode ?? "normal") === (b.blendMode ?? "normal")
  && !!a.reverse === !!b.reverse
  && !!a.freezeFrame === !!b.freezeFrame
  && JSON.stringify(a.speedKeyframes ?? []) === JSON.stringify(b.speedKeyframes ?? [])
  && clipFramingKey(a) === clipFramingKey(b);

const isOverlay = (m: MediaAsset | undefined) => m?.kind === "image" || (m?.kind === "graphic" && !m.graphic?.fullFrame);

/** Compare the framing underneath a card in the card's own clock. Splits and upstream cuts
 * can change clip IDs and local keyframe times without changing the picture behind it. */
function framingBelow(layers: MediaClip[][], card: MediaClip, assets: ReadonlyMap<string, MediaAsset>) {
  const looks: { from: number; to: number; key: string }[] = [];
  const end = clipEnd(card);
  for (const layer of layers) {
    if (layer.includes(card)) break;
    for (const c of layer) {
      if (c.timelineIn >= end || assets.get(c.mediaId)?.kind !== "video") continue;
      const from = round3(Math.max(0, c.timelineIn - card.timelineIn));
      const to = round3(Math.min(end, clipEnd(c)) - card.timelineIn);
      if (to <= from) continue;
      const key = clipFramingKey({ ...c, keyframes: c.keyframes?.map(k => ({ ...k, time: round3(k.time + c.timelineIn - card.timelineIn) })) });
      const last = looks.at(-1);
      if (last && last.to === from && last.key === key) last.to = to;
      else looks.push({ from, to, key });
    }
  }
  return JSON.stringify(looks);
}

/** A new framing behind an unchanged overlay also needs a fresh comparison. */
export function changedInserts(before: Timeline | null, after: Timeline, media: MediaAsset[], fps = 30) {
  const assets = new Map(media.map(m => [m.id, m]));
  const beforeLayers = before ? visible(before) : [], afterLayers = visible(after);
  const old = new Map(beforeLayers.flat().map(c => [c.id, c]));
  const afterInserts = visibleInserts(after, assets, afterLayers);
  let baseMap: TimeMap | undefined;
  let beforeBaseEnd = 0;
  const ensureBaseMap = () => {
    if (baseMap || !before) return baseMap;
    const beforeInsertIds = new Set(visibleInserts(before, assets, beforeLayers).map(i => i.clip.id));
    const afterInsertIds = new Set(afterInserts.map(i => i.clip.id));
    const baseOnly = (tl: Timeline, skip: ReadonlySet<string>): Timeline => ({
      ...tl,
      tracks: tl.tracks.filter(t => t.kind !== "caption").map(t => ({
        ...t,
        clips: t.clips.filter(c => c.kind !== "media" || !skip.has(c.id)),
      })),
    });
    const baseBefore = baseOnly(before, beforeInsertIds);
    const baseAfter = baseOnly(after, afterInsertIds);
    beforeBaseEnd = timelineDuration(baseBefore);
    baseMap = makeTimeMap(baseBefore, baseAfter, fps);
    return baseMap;
  };
  const tol = Math.max(0.002, 0.5 / Math.max(1, fps));
  const anchoredSame = (prev: MediaClip, curr: MediaClip) => {
    const map = ensureBaseMap();
    if (!map) return false;
    const pStart = prev.timelineIn, pEnd = clipEnd(prev);
    const cStart = curr.timelineIn, cEnd = clipEnd(curr);
    const maps = (tBefore: number, tAfter: number, side: "left" | "right") => {
      const m = map(tBefore, side);
      return m !== null && Math.abs(m - tAfter) <= tol;
    };
    if (pStart > 1e-4 && !maps(pStart, cStart, "left")) return false;
    if (!maps(pStart, cStart, "right")) return false;
    if (!maps(pEnd, cEnd, "left")) return false;
    if (pEnd < beforeBaseEnd - 1e-4 && !maps(pEnd, cEnd, "right")) return false;
    const pMid = (pStart + pEnd) / 2, cMid = (cStart + cEnd) / 2;
    if (pEnd - pStart > 1e-4 && !maps(pMid, cMid, "right") && !maps(pMid, cMid, "left")) return false;
    return true;
  };
  return afterInserts.flatMap(({ clip: c, asset: m }) => {
    const prev = old.get(c.id);
    if (prev && sameClipContent(prev, c) && anchoredSame(prev, c)
      && (!isOverlay(m) || framingBelow(beforeLayers, prev, assets) === framingBelow(afterLayers, c, assets))) return [];
    return [{ clip: c.id, mediaId: c.mediaId, kind: m.kind, name: m.name, from: c.timelineIn, to: clipEnd(c), ...(c.shot && { ofShot: true as const }) }];
  }).sort((a, b) => a.from - b.from);
}

/** A possible edit, never applied by the check. A rendered page may already fade
 * within its own pixels. In that case slide its last steady picture as one layer
 * without changing the design, its entrance or the clip's end. */
function slideExitOption(clip: MediaClip, asset: MediaAsset, move: PanelExit, fps: number) {
  if (clip.keyframes?.length || clip.mask || clip.reverse || clip.speed !== 1 ||
      clip.speedKeyframes?.length || clip.freezeFrame || asset.hasAudio) return;
  const local = move.start - clip.timelineIn;
  if (local <= Math.max(clip.videoFadeIn, 1 / fps) || move.start >= clipEnd(clip)) return;
  const x = clip.transform?.x ?? 0;
  const ops: TimelineOp[] = [];
  let clipId = clip.id, offset = local;
  const baked = asset.graphic?.fadesOut && clip.sourceOut >= (asset.duration ?? clip.sourceOut) - 1 / fps;
  if (baked) {
    const source = clip.sourceIn + local;
    if (!asset.graphic?.holds?.some(h => h.start <= source && h.end >= source)) return;
    clipId = newId("clip");
    ops.push({ op: "splitClip", clipId: clip.id, at: move.start, newClipId: clipId });
    offset = 0;
  }
  ops.push({ op: "updateClip", clipId, patch: {
    ...(baked && { freezeFrame: true }), videoFadeOut: 0,
    keyframes: [
      { time: offset, transform: { x }, ease: move.ease },
      { time: offset + (move.end - move.start), transform: { x: x + move.dx }, ease: "linear" },
    ],
  } });
  return { ops, note: baked
    ? "Unsaved. Slide the steady frame at the start of the return with the panel, bypassing the rendered exit. Check it in timeline_frame before using these ops."
    : "Unsaved. Slide the whole overlay with the panel edge without a clip fade. Check it in timeline_frame before using these ops." };
}

/** The saved edit owns the times. Snapping, a ripple and a speed change can all move the preview's cues. */
export async function insertCues(before: Timeline | null, saved: Timeline, media: MediaAsset[], read: MediaSession["transcriptWords"], fps = 30) {
  const all = changedInserts(before, saved, media, fps);
  if (!all.length) return;
  const shown = spread(all, 20);
  const clips = new Map(visible(saved).flat().map(c => [c.id, c]));
  const end = timelineDuration(saved);
  const words = await visualWords(saved, shown, read);
  // A synced screen is often parked at zero opacity under the finished insert. Give its real
  // source time for media_frame without claiming it is visible or that it supports the claim.
  const parked = saved.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips)
    .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.opacity === 0 &&
      media.some(m => m.id === c.mediaId && m.kind === "video"));
  return {
    version: saved.version,
    inserts: shown.map(s => {
      const at = (s.from + s.to) / 2;
      const other = parked.find(c => c.mediaId !== s.mediaId && c.timelineIn <= at && clipEnd(c) > at);
      const asset = media.find(m => m.id === s.mediaId)!;
      const overlay = isOverlay(asset);
      // A saved shot's room beside the speaker and its moves are the editor's already: only what the card shows is new.
      const { entry, exit, panelExit } = overlay && !s.ofShot ? graphicEdgeMoves(saved, media, s.from, s.to, fps, s.clip) : {};
      const slide = panelExit && slideExitOption(clips.get(s.clip)!, asset, panelExit, fps);
      return { clip: s.clip, kind: s.kind, name: s.name, from: round3(s.from), to: round3(s.to), ...cueWords(words, s),
        ...(overlay && !s.ofShot && { overlay: true }), ...(s.ofShot && { ofShot: true }),
        ...(entry && { cameraEntry: { from: round3(Math.max(0, entry.start)), to: round3(Math.min(end, entry.end)) } }),
        ...(exit && { cameraExit: { from: round3(Math.max(0, exit.start)), to: round3(Math.min(end, exit.end)) } }),
        ...(panelExit && { panelTravel: { frameWidths: panelExit.dx, ease: panelExit.ease } }),
        ...(slide && { slideExitOption: slide }),
        ...(other && { hiddenRecording: { mediaId: other.mediaId, sourceTime: round3(timelineToSource(other, at)) } }) };
    }),
    ...(all.length > shown.length && { more: all.length - shown.length }),
  };
}
