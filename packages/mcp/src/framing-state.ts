import { clipEnd, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { isOpaqueAsset } from "./brief-pictures.js";
import type { Box } from "./framing.js";

export interface Layer {
  clip: MediaClip;
  order: number;
  source: { width: number; height: number };
}

export interface FramingState {
  zoom: number;
  frame: Box;
  region: Box;
}

/** Relative zoom change (4%) or framing/region edge shift (3%) required to count as a noticeable framing change. */
export const ZOOM_CHANGE = 0.04;
export const BOX_CHANGE = 0.03;
/** Minimum visible canvas share so small corner PiP insets aren't checked as main camera/screen framing. */
export const MIN_VISIBLE_SHARE = 0.25;
/** Sub-half-frame rounding tolerance (at 30 fps) for abutting clip boundaries. */
export const SEAM_SLACK = 0.017;

export function framingChanged(a: FramingState | null, b: FramingState | null): boolean {
  if (!a || !b) return false;
  if (Math.abs(b.zoom / a.zoom - 1) >= ZOOM_CHANGE) return true;
  if (a.frame.some((v, i) => Math.abs(v - b.frame[i]!) >= BOX_CHANGE)) return true;
  if (a.region.some((v, i) => Math.abs(v - b.region[i]!) >= BOX_CHANGE)) return true;
  return false;
}

export function visibleOpaqueLayers(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
): { layers: Layer[]; byTrack: Map<number, Layer[]>; layersDesc: Layer[] } {
  const assets = new Map(media.map(m => [m.id, m]));
  const layers: Layer[] = timeline.tracks.flatMap((track, order) => track.kind !== "video" || track.hidden ? [] :
    track.clips.flatMap(clip => {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity <= 0) return [];
      const asset = assets.get(clip.mediaId);
      if (!isOpaqueAsset(asset)) return [];
      return [{ clip, order, source: { width: asset.width || canvas.width, height: asset.height || canvas.height } }];
    }));
  const byTrack = new Map<number, Layer[]>();
  for (const layer of layers) {
    const track = byTrack.get(layer.order);
    if (track) track.push(layer);
    else byTrack.set(layer.order, [layer]);
  }
  for (const list of byTrack.values()) list.sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);
  const layersDesc = [...layers].sort((a, b) => b.order - a.order || a.clip.timelineIn - b.clip.timelineIn);
  return { layers, byTrack, layersDesc };
}

export function mediaClipIndex(tl: Timeline): Map<string, MediaClip> {
  const clips = new Map<string, MediaClip>();
  for (const track of tl.tracks) for (const clip of track.clips) if (clip.kind === "media") clips.set(clip.id, clip);
  return clips;
}

export function sourceClockAnchor(clip: MediaClip | undefined, at: number): string {
  return clip && at >= clip.timelineIn - 0.05 && at <= clipEnd(clip) + 0.05
    ? (clip.sourceIn + Math.max(0, at - clip.timelineIn) * (clip.speed ?? 1)).toFixed(1)
    : at.toFixed(1);
}
