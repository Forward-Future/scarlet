import { clipRange, type Change, type Clip, type TimeRange, type Timeline, type Track } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { editKey } from "./keptEdits";

interface SpotClips {
  clipIds: string[];
  overlayClipIds: string[];
}

function safeClipRange(clip: Clip | undefined): TimeRange | undefined {
  if (!clip) return undefined;
  try { return clipRange(clip); } catch { return undefined; }
}

/**
 * Map each applied edit in a thread to the clip IDs (and overlay/caption clip IDs) touched by its ops.
 * For multi-edit changes, assigns each op to the single edit with highest IoU so adjacent clips (e.g. a shifted graphic
 * overlapping a neighbour's earlier span) stay cleanly separated.
 */
export function editClipIdsBySpot(changes: readonly Change[], edits: readonly Omit<ThreadEdit, "at">[], timeline: Timeline | null | undefined): Map<string, SpotClips> {
  const result = new Map<string, { clipIds: Set<string>; overlayClipIds: Set<string> }>();
  if (!edits.length) return new Map();
  const baseVideo = timeline?.tracks.find(t => t.kind === "video")?.id;
  const clipMap = new Map<string, { clip: Clip; trackId: string; trackKind: Track["kind"]; range?: TimeRange }>();
  if (timeline) {
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (clipMap.has(clip.id)) continue;
        clipMap.set(clip.id, { clip, trackId: track.id, trackKind: track.kind, range: safeClipRange(clip) });
      }
    }
  }
  const byChangeId = new Map(changes.map(c => [c.id, c]));
  const addClipToEdit = (key: string, clipId: string, overlay: boolean) => {
    let bucket = result.get(key);
    if (!bucket) { bucket = { clipIds: new Set(), overlayClipIds: new Set() }; result.set(key, bucket); }
    bucket.clipIds.add(clipId);
    if (overlay) bucket.overlayClipIds.add(clipId);
  };
  const assignForChange = (change: Change, changeEdits: readonly Omit<ThreadEdit, "at">[]) => {
    const ops = (change.ops ?? []) as Record<string, unknown>[];
    if (!ops.length) return;
    const addedTracks = new Map<string, Track["kind"]>();
    for (const op of ops) {
      const track = op.op === "addTrack" ? op.track as Partial<Track> | undefined : undefined;
      if (track?.id && track.kind) addedTracks.set(track.id, track.kind);
    }
    const trackKindOf = (trackId?: string) => !trackId ? undefined
      : addedTracks.get(trackId) ?? timeline?.tracks.find(t => t.id === trackId)?.kind;
    for (const op of ops) {
      let clipId: string | undefined;
      let trackId: string | undefined;
      let opRange: TimeRange | undefined;
      let clipLabel: string | undefined;
      if (op.op === "addClip") {
        const clip = op.clip as Clip | undefined;
        if (!clip?.id) continue;
        clipId = clip.id;
        const info = clipMap.get(clipId);
        trackId = typeof op.trackId === "string" ? op.trackId : info?.trackId;
        opRange = info?.range ?? safeClipRange(clip);
        clipLabel = clip.label ?? info?.clip.label;
      } else if (op.op === "updateClip" || op.op === "moveClip" || op.op === "removeClip") {
        if (typeof op.clipId !== "string") continue;
        clipId = op.clipId;
        const info = clipMap.get(clipId);
        trackId = info?.trackId;
        opRange = info?.range;
        clipLabel = info?.clip.label;
      } else {
        continue;
      }
      const kind = trackKindOf(trackId);
      const isOverlay = !!trackId && trackId !== baseVideo && (kind === "video" || kind === "caption");
      if (changeEdits.length === 1) {
        addClipToEdit(editKey(changeEdits[0]!), clipId, isOverlay);
        continue;
      }
      let target: Omit<ThreadEdit, "at"> | undefined;
      if (opRange) {
        let bestIoU = 0;
        for (const edit of changeEdits) {
          const inter = Math.min(opRange.end, edit.range.end) - Math.max(opRange.start, edit.range.start);
          if (inter <= 0.05) continue;
          const union = Math.max(opRange.end, edit.range.end) - Math.min(opRange.start, edit.range.start);
          const iou = union > 0 ? inter / union : 0;
          if (iou > bestIoU) { bestIoU = iou; target = edit; }
        }
      }
      if (!target && clipLabel) {
        const norm = clipLabel.trim().toLowerCase();
        const matches = changeEdits.filter(e => e.label.trim().toLowerCase() === norm);
        if (matches.length === 1) target = matches[0];
      }
      if (target) addClipToEdit(editKey(target), clipId, isOverlay);
    }
  };
  const editsByChange = new Map<string, Omit<ThreadEdit, "at">[]>();
  for (const edit of edits) {
    const list = editsByChange.get(edit.changeId);
    if (list) list.push(edit); else editsByChange.set(edit.changeId, [edit]);
  }
  for (const [changeId, changeEdits] of editsByChange) {
    const change = byChangeId.get(changeId);
    if (change) assignForChange(change, changeEdits);
  }
  for (const edit of edits) {
    const key = editKey(edit);
    if (result.has(key) || !edit.previous.length) continue;
    for (let i = edit.previous.length - 1; i >= 0 && !result.has(key); i--) {
      const prevChange = byChangeId.get(edit.previous[i]!.changeId);
      if (prevChange) assignForChange(prevChange, [edit]);
    }
  }
  return new Map([...result.entries()].map(([k, v]) => [k, { clipIds: [...v.clipIds], overlayClipIds: [...v.overlayClipIds] }]));
}
