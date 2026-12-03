import { useEffect, useRef, useState } from "react";
import type { StyleGuideRecord } from "@scarlet/shared";
import { computerApi } from "../../lib/computerApi";

/** Format seconds cleanly as `m:ss` (or `h:mm:ss` for hour-long clips). */
export function formatPreviewTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Background footage behind transparent style previews (graphics, transitions, and empty stages):
 * plays the editor's custom looping muted video or still photo when set, otherwise Scarlet's default studio silhouette.
 */
export function PreviewBackdropMedia({
  guide,
  interactive = false,
  paused = false,
}: {
  guide: StyleGuideRecord | null | undefined;
  /** Holds the footage on its frame while the preview it sits behind is paused. */
  paused?: boolean;
  /** When true (e.g., standalone backdrop view), still muted and looping without blocking pointer events. */
  interactive?: boolean;
}) {
  const backdrop = guide?.previewBackdrop;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoFailed, setVideoFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const reducedMotion = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

  const stamp = backdrop?.updatedAt;
  const posterUrl = guide && backdrop
    ? computerApi().styleGuidePreviewBackdropUrl(guide.id, "poster", stamp)
    : undefined;
  const videoUrl = guide && backdrop?.kind === "video"
    ? computerApi().styleGuidePreviewBackdropUrl(guide.id, "video", stamp)
    : undefined;

  useEffect(() => {
    setVideoFailed(false);
    setPosterFailed(false);
  }, [guide?.id, stamp, backdrop?.kind]);

  const showVideo = Boolean(videoUrl && !videoFailed && !reducedMotion);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !showVideo) return;
    el.muted = true;
    if (paused) {
      el.pause?.();
      return;
    }
    const p = el.play?.();
    if (p && typeof p.catch === "function") p.catch(() => undefined);
  }, [showVideo, videoUrl, paused]);

  if (showVideo && videoUrl) {
    return (
      <video
        ref={videoRef}
        className={`sg-backdrop-media ${interactive ? "is-standalone" : ""}`}
        src={videoUrl}
        poster={posterUrl}
        autoPlay={!paused}
        loop
        muted
        playsInline
        aria-hidden="true"
        onError={() => setVideoFailed(true)}
      />
    );
  }

  if (posterUrl && !posterFailed) {
    return (
      <img
        className={`sg-backdrop-media ${interactive ? "is-standalone" : ""}`}
        src={posterUrl}
        alt=""
        aria-hidden="true"
        onError={() => setPosterFailed(true)}
      />
    );
  }

  return (
    <div className="sg-ab-scene-a" aria-hidden="true">
      <div className="sg-ab-silhouette" />
      <div className="sg-ab-desk" />
    </div>
  );
}
