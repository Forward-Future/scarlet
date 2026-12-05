import { clipEnd, timelineToSource, type MediaAsset, type MediaClip, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import { audibleMediaClips, round3 } from "./analysis.js";
import type { MediaSession } from "./media-session.js";
import { timelineWords, type TimelineWord } from "./timeline-perception.js";

type Span = { from: number; to: number };
const reach = 6;

function spread<T>(items: T[], limit: number): T[] {
  return items.length <= limit ? items : Array.from({ length: limit }, (_, i) =>
    items[Math.round(i * (items.length - 1) / (limit - 1))]!);
}

/** A demo's midpoint misses a stray shot at the start or end. Keep the batch within timelinePictures' limit. */
export function insertFrames<T extends Span & { kind: MediaAsset["kind"] }>(inserts: T[]) {
  const middles = spread(inserts, 6).map(cue => ({ cue, at: (cue.from + cue.to) / 2 }));
  const edges = middles.flatMap(({ cue }) => {
    if (cue.kind !== "video") return [];
    const inside = Math.min(.1, (cue.to - cue.from) / 4);
    return [{ cue, at: cue.from + inside }, { cue, at: cue.to - inside }];
  });
  return [...middles, ...edges.slice(0, 6 - middles.length)].sort((a, b) => a.at - b.at);
}

/** Read existing transcripts only, once per audible recording. A visual check never starts a transcription. */
export async function visualWords(tl: Timeline, spans: Span[], read: MediaSession["transcriptWords"]) {
  if (!spans.length) return [];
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
  return timelineWords(spoken, transcripts, {
    start: Math.min(...spans.map(s => s.from)) - reach, end: Math.max(...spans.map(s => s.to)) + reach,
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

/** Only inspect placed or retimed inserts. A camera cut or a sound-only change needs no new card review. */
export function changedInserts(before: Timeline | null, after: Timeline, media: MediaAsset[]) {
  const old = new Map(before && visible(before).flat().map(c => [c.id, c]));
  const assets = new Map(media.map(m => [m.id, m]));
  const layers = visible(after);
  const first = layers.findIndex(layer => layer.length);
  // A second framing of the same camera is already checked by the framing and cut reports.
  const lower = new Set<string>();
  return layers.flatMap((clips, index) => {
    if (index > 0) for (const c of layers[index - 1]!) lower.add(c.mediaId);
    return clips.flatMap(c => {
      const m = assets.get(c.mediaId);
      if (!m || !(m.kind === "graphic" || m.kind === "image" || (m.kind === "video" && index > first && !lower.has(c.mediaId)))) return [];
      const prev = old.get(c.id);
      if (prev && prev.mediaId === c.mediaId && prev.sourceIn === c.sourceIn && prev.sourceOut === c.sourceOut &&
          prev.timelineIn === c.timelineIn && prev.speed === c.speed && clipEnd(prev) === clipEnd(c)) return [];
      return [{ clip: c.id, kind: m.kind, name: m.name, from: c.timelineIn, to: clipEnd(c) }];
    });
  }).sort((a, b) => a.from - b.from);
}

/** The saved edit owns the times. Snapping, a ripple and a speed change can all move the preview's cues. */
export async function insertCues(before: Timeline | null, saved: Timeline, media: MediaAsset[], read: MediaSession["transcriptWords"]) {
  const all = changedInserts(before, saved, media);
  if (!all.length) return;
  const shown = spread(all, 20);
  const words = await visualWords(saved, shown, read);
  if (!words.length) return;
  // A synced screen is often parked at zero opacity under the finished insert. Give its real
  // source time for media_frame without claiming it is visible or that it supports the claim.
  const parked = saved.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips)
    .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.opacity === 0 &&
      media.some(m => m.id === c.mediaId && m.kind === "video"));
  return {
    version: saved.version,
    inserts: shown.map(s => {
      const at = (s.from + s.to) / 2;
      const other = parked.find(c => c.timelineIn <= at && clipEnd(c) > at);
      return { clip: s.clip, kind: s.kind, name: s.name, from: round3(s.from), to: round3(s.to), ...cueWords(words, s),
        ...(other && { hiddenRecording: { mediaId: other.mediaId, sourceTime: round3(timelineToSource(other, at)) } }) };
    }),
    ...(all.length > shown.length && { more: all.length - shown.length }),
  };
}
