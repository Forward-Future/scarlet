import type { Thread, ThreadEdit } from "@scarlet/shared";
import { clipRange, mergeRanges, timelineDuration, type Change, type MediaAsset, type TimeRange, type Timeline } from "@scarlet/timeline";
import { editKey, editStretch } from "../../lib/editMoments";
import type { LocatedReview } from "../../pages/simple/types";

export type ReviewBarMark = {
  start: number;
  end?: number;
  label: string;
  kind: "asset" | "cut" | "edit";
  edit?: ThreadEdit;
  partKey?: string;
  open?: () => void;
};

interface ReviewBarInput {
  timeline: Timeline | null | undefined;
  media: readonly MediaAsset[];
  threads: readonly Thread[];
  reviews: ReadonlyMap<string, LocatedReview>;
  open?(thread: Thread, edit: ThreadEdit, part?: TimeRange): void;
}

const coveredDuration = (ranges: TimeRange[]) =>
  ranges.length ? mergeRanges(ranges).reduce((sum, r) => sum + Math.max(0, r.end - r.start), 0) : 0;

const isRawVideo = (file: MediaAsset | undefined): file is MediaAsset =>
  !!file && file.kind === "video" && !file.graphic && !file.source && !file.hasAlpha && file.provenance?.by !== "agent";

const isWholeTrackChange = (change: Change) =>
  (change.ops?.length ?? 0) > 0 && change.ops!.every(op => op.op === "updateTrack" || op.op === "setTimeline");

/** Artwork stays marked for as long as it plays, whoever placed it and however it was reviewed. */
function assetMarks(timeline: Timeline, media: readonly MediaAsset[], duration: number): ReviewBarMark[] {
  const files = new Map(media.map(file => [file.id, file]));
  const base = timeline.tracks.find(track => track.kind === "video"
    && track.clips.some(c => c.kind === "media" && isRawVideo(files.get(c.mediaId))));
  const recordings = new Set<string>();
  const baseRanges: TimeRange[] = [];
  let baseMediaDuration = 0;
  for (const clip of base?.clips ?? []) {
    if (clip.kind !== "media") continue;
    const file = files.get(clip.mediaId);
    if (!isRawVideo(file)) continue;
    recordings.add(file.id);
    const range = clipRange(clip);
    if (range.end > range.start) baseRanges.push(range);
    if (file.duration && file.duration > baseMediaDuration) baseMediaDuration = file.duration;
  }
  const baseCoverage = coveredDuration(baseRanges);
  // A synced camera or screen recording on another track (such as V2 above a screen track, or a
  // camera carrying the dialogue audio) is primary footage, not B-roll or a motion graphic.
  const audioRanges = new Map<string, TimeRange[]>();
  for (const track of timeline.tracks) {
    if (track.kind === "audio" && !track.muted) {
      for (const clip of track.clips) {
        if (clip.kind !== "media" || clip.enabled === false) continue;
        const file = files.get(clip.mediaId);
        if (!isRawVideo(file) || recordings.has(file.id)) continue;
        const range = clipRange(clip);
        if (range.end > range.start) (audioRanges.get(file.id) ?? audioRanges.set(file.id, []).get(file.id)!).push(range);
      }
      continue;
    }
    if (track.kind !== "video" || track === base || !baseCoverage) continue;
    const byMedia = new Map<string, TimeRange[]>();
    for (const clip of track.clips) {
      if (clip.kind !== "media") continue;
      const file = files.get(clip.mediaId);
      if (!isRawVideo(file) || recordings.has(file.id)) continue;
      const range = clipRange(clip);
      if (range.end > range.start) (byMedia.get(file.id) ?? byMedia.set(file.id, []).get(file.id)!).push(range);
    }
    for (const [mediaId, ranges] of byMedia) {
      const file = files.get(mediaId)!;
      const similarLength = !baseMediaDuration || !file.duration || file.duration >= baseMediaDuration * 0.5;
      if (similarLength && coveredDuration(ranges) >= baseCoverage * 0.8) recordings.add(mediaId);
    }
  }
  for (const [mediaId, ranges] of audioRanges) {
    if (coveredDuration(ranges) >= duration * 0.5) recordings.add(mediaId);
  }
  const marks: ReviewBarMark[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity === 0) continue;
      const file = files.get(clip.mediaId);
      if (!file || file.kind === "audio") continue;
      if (isRawVideo(file) && recordings.has(file.id)) continue;
      const range = clipRange(clip);
      if (range.end > range.start) marks.push({ kind: "asset", ...range, label: clip.label || file.name });
    }
  }
  return marks;
}

/**
 * The engine already projects live edits onto the current cut. Saved ranges in a request can be on
 * an earlier clock, and a cut's preview range includes footage on both sides of the actual join.
 */
export function reviewBarMarks({ timeline, media, threads, reviews, open }: ReviewBarInput): ReviewBarMark[] {
  if (!timeline) return [];
  const duration = timelineDuration(timeline);
  if (!duration) return [];
  const marks = assetMarks(timeline, media, duration);
  const edits: { changeId: string; mark: ReviewBarMark & { kind: "edit"; end: number } }[] = [];
  const wholeTrack = new Set<string>();
  const decisions = new Map<string, { thread: Thread; edit: ThreadEdit; state?: "check" | "kept" }>();
  for (const thread of threads) {
    const all = [...thread.changes, ...thread.flagged ?? []];
    for (const change of all) if (isWholeTrackChange(change)) wholeTrack.add(change.id);
    const review = reviews.get(thread.id);
    if (!review || review.head !== timeline.version) continue;
    const changes = new Map(all.map(change => [change.id, change]));
    for (const { edit, state } of review.markers) {
      if (edit.rejected || edit.marker || edit.onlyCheck) continue;
      const change = changes.get(edit.changeId);
      if (!change || change.state !== "approved" || change.author.type === "human") continue;
      // A dialogue pass can apply automatically after the last call. Its individual decisions count.
      if (change.decidedBy?.type === "human" && !change.autoApplied && !change.approvedByTool && !change.appliedReview
        && !edit.recheck && !edit.reviewRef) continue;
      // Another request may have flagged this same edit. Its pending check wins over the original
      // listing, and keeping it also settles an otherwise unflagged automatic edit.
      const key = editKey(edit);
      const previous = decisions.get(key);
      if (previous && state !== "check" && (previous.state === "check" || !state)) continue;
      decisions.set(key, { thread, edit, state });
    }
  }
  const edge = Math.min(1, duration * 0.02);
  for (const { thread, edit, state } of decisions.values()) {
    if (state === "kept") continue;
    const label = edit.label.trim() || edit.summary || thread.title;
    const removed = edit.beforeCut?.removed;
    const parts = edit.affected ?? [{ ...editStretch(edit), kind: removed ? "cut" : edit.kind,
      removedSeconds: removed && removed.end - removed.start }];
    for (const [index, part] of parts.entries()) {
      // A single approval can cover distant moments. Play the part the editor actually picked.
      const partKey = `${editKey(edit)}/${edit.affected?.[index]?.changeId ?? ""}/${index}`;
      const target = { edit, label, partKey, open: open && (parts.length > 1
        ? () => open(thread, edit, { start: part.start, end: part.end }) : () => open(thread, edit)) };
      if (part.kind === "cut" && part.start === part.end) {
        const seconds = part.removedSeconds;
        const label = seconds && seconds > 0 ? `Cut · ${seconds.toFixed(seconds < .1 ? 2 : 1)} s` : target.label;
        if (part.start >= 0 && part.start <= duration) marks.push({ ...target, kind: "cut", start: part.start, label });
      } else {
        const partChangeId = edit.affected?.[index]?.changeId ?? edit.changeId;
        if (wholeTrack.has(partChangeId)) continue;
        const start = Math.max(0, part.start), end = Math.min(duration, part.end);
        if (end > start && !(start <= edge && end >= duration - edge)) {
          edits.push({ changeId: partChangeId, mark: { ...target, kind: "edit", start, end } });
        }
      }
    }
  }
  const byChange = new Map<string, TimeRange[]>();
  for (const { changeId, mark } of edits) {
    (byChange.get(changeId) ?? byChange.set(changeId, []).get(changeId)!).push({ start: mark.start, end: mark.end });
  }
  const wholeChanges = new Set<string>();
  for (const [changeId, ranges] of byChange) {
    if (coveredDuration(ranges) >= duration * 0.98) wholeChanges.add(changeId);
  }
  for (const { changeId, mark } of edits) {
    if (!wholeChanges.has(changeId)) marks.push(mark);
  }
  return marks.sort((a, b) => a.start - b.start);
}
