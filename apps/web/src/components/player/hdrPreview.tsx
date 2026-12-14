import { useCallback, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { clipEnd, previewPixelHeight, type MediaAsset, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { playsChosenTrack } from "../../lib/upload";
import { usePlaybackCache } from "./usePlaybackCache";

type Transfer = "hlg" | "pq";
type Fallback = "slow" | "error";
const preference = "scarlet.sdrPreview";
const useSdr = create<boolean>(() => {
  try { return localStorage.getItem(preference) === "true"; } catch { return false; }
});
// Why the HDR preview gave way to SDR, kept for the session: each new version of the edit would only fail or stutter
// again. Kept per project, file, render settings and transfer, so other footage and changed settings try HDR afresh.
const useFallbacks = create<Partial<Record<string, Fallback>>>(() => ({}));

export function timelineHdr(media: MediaAsset[], timeline?: Timeline | null, range?: TimeRange): Transfer | undefined {
  if (!timeline) return;
  const hdr = new Map(media.filter(m => m.kind === "video" && m.color?.hdr).map(m => [m.id, m.color!.hdr]));
  if (!hdr.size) return;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind === "media" && clip.enabled !== false && clip.opacity !== 0 && hdr.has(clip.mediaId) &&
          (!range || (clip.timelineIn < range.end && clipEnd(clip) > range.start))) return hdr.get(clip.mediaId);
    }
  }
}

// WebKit reports dynamic-range but may not implement the video-specific query.
export function hdrDisplay() {
  if (!window.matchMedia) return;
  const video = window.matchMedia("(video-dynamic-range: high)");
  return video.matches || window.matchMedia("(video-dynamic-range: standard)").matches ? video : window.matchMedia("(dynamic-range: high)");
}

export async function hdrDecoder(transferFunction: Transfer, width: number, height: number, framerate: number) {
  const contentType = 'video/mp4; codecs="hvc1.2.4.L153.B0"';
  if (!document.createElement("video").canPlayType(contentType)) return false;
  if (!navigator.mediaCapabilities?.decodingInfo) return true;
  try {
    const result = await navigator.mediaCapabilities.decodingInfo({ type: "file",
      video: { contentType, width, height, framerate, bitrate: 6_000_000, colorGamut: "rec2020", transferFunction } });
    return result.supported && result.smooth;
  } catch { return false; }
}

function useHdrSupport(transfer: Transfer | undefined, width: number, height: number, fps: number) {
  const key = transfer && [transfer, width, height, fps].join("/");
  const [checked, setChecked] = useState<{ key: string; supported: boolean }>();
  useEffect(() => {
    if (!key || !transfer) return;
    const display = hdrDisplay();
    let check = 0;
    const refresh = () => {
      const id = ++check;
      if (!display?.matches) { setChecked({ key, supported: false }); return; }
      void hdrDecoder(transfer, width, height, fps).then(supported => {
        if (id === check) setChecked({ key, supported });
      });
    };
    refresh();
    display?.addEventListener("change", refresh);
    return () => { check++; display?.removeEventListener("change", refresh); };
  }, [key, transfer, width, height, fps]);
  return key && checked?.key === key ? checked.supported : undefined;
}

export function useMonitorCache(project: Project, media: MediaAsset[], timeline: Timeline | null | undefined, options: {
  version?: string; source?: MediaAsset; automatic: boolean; settingsRevision?: number;
}) {
  const { source, version, automatic, settingsRevision } = options;
  const transfer = useMemo(() => source ? (source.kind === "video" ? source.color?.hdr : undefined)
    : timelineHdr(media, timeline), [source, media, timeline]);
  const settings = project.settings;
  const height = source?.height || previewPixelHeight(settings);
  const width = source?.width || 2 * Math.round(settings.width * height / settings.height / 2);
  const supported = useHdrSupport(transfer, width, height, source?.fps || settings.fps);
  const sdr = useSdr();
  const key = JSON.stringify([project.id, source?.id, settingsRevision, transfer]);
  const fallback = useFallbacks(s => s[key]);
  const fail = useCallback((reason: Fallback) => useFallbacks.setState({ [key]: reason }), [key]);
  const available = supported && !(source && playsChosenTrack(source));
  const enabled = !!available && !sdr && !fallback;
  const original = enabled && source ? api.mediaFileUrl(source.id) : undefined;
  const result = usePlaybackCache(project, {
    version, mediaId: source?.kind === "video" && !original ? source.id : undefined, settingsRevision,
    hdrPreview: enabled && !!version, automatic: (automatic || enabled) && (!transfer || supported !== undefined),
  });
  const cache = result.cache;
  useEffect(() => {
    if (enabled && cache?.state === "failed") fail("error");
  }, [enabled, cache?.state, fail]);
  const toggle = () => {
    useFallbacks.setState({ [key]: undefined });
    useSdr.setState(enabled, true);
    try { localStorage.setItem(preference, String(enabled)); } catch { /* Session only. */ }
  };
  const hdr = transfer ? { enabled, url: original ?? (enabled ? cache?.url : undefined), fallback, fail,
    toggle: available ? toggle : undefined } : undefined;
  return { ...result, ...(hdr && { hdr }) };
}

export function PreviewRange({ hdr, showing, comparison }: {
  hdr: ReturnType<typeof useMonitorCache>["hdr"]; showing: boolean; comparison: boolean;
}) {
  if (!hdr) return null;
  const toggle = comparison ? undefined : hdr.toggle;
  const title = comparison ? "This comparison uses an SDR preview."
    : !toggle ? "HDR footage shown in SDR. HDR playback is unavailable here."
    : showing ? "HDR preview. Switch to SDR for smoother playback."
    : hdr.fallback ? (hdr.fallback === "slow" ? "Switched to SDR for smoother playback." : "HDR preview unavailable.") + " Try HDR again."
    : hdr.enabled ? "Showing SDR while the HDR preview loads. Keep using SDR."
    : "SDR preview. Switch to automatic HDR.";
  const label = showing ? "HDR" : "SDR";
  return toggle ? <button type="button" className="preview-range" title={title} aria-label={title} onClick={toggle}>{label}</button>
    : <span className="preview-range" title={title} aria-label={title}>{label}</span>;
}
