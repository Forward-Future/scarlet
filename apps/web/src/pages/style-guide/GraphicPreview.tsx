import { useEffect, useRef, useState, type MouseEvent } from "react";
import { dbToLinearGain, type StyleGuideGraphic, type StyleGuideGraphicKind, type StyleGuideRecord } from "@scarlet/shared";
import { Icon } from "../../components/ui/primitives";
import { computerApi } from "../../lib/computerApi";
import { HtmlGraphicPreview } from "./HtmlGraphicPreview";
import { PreviewBackdropMedia } from "./PreviewBackdropMedia";

const VIDEO_EXT = /\.(?:mp4|mov|webm|mkv|m4v|avi|mts|mxf)$/i;

export const GRAPHIC_KIND_LABEL: Record<StyleGuideGraphicKind, string> = {
  graphic: "Graphic",
  overlay: "Overlay",
  sting: "Sting",
  intro: "Intro",
  outro: "Outro",
};

export function isVideoGraphic(guide: StyleGuideRecord | null, graphic: StyleGuideGraphic): boolean {
  if (!guide || !graphic.assetId) return false;
  const asset = guide.assets.find(a => a.id === graphic.assetId);
  if (!asset) return false;
  return Boolean(asset.mime?.startsWith("video/") || VIDEO_EXT.test(asset.name));
}

export function isHtmlGraphic(graphic: StyleGuideGraphic): boolean {
  return Boolean(graphic.html?.trim());
}

function cornerClass(graphic: StyleGuideGraphic): string {
  if (graphic.kind !== "overlay" || !graphic.placement) return "";
  // Full-frame 16:9 overlays already bake their placement into the canvas; only small logos/bugs need corner anchoring.
  if (graphic.width && graphic.height && graphic.width >= 640 && graphic.width / graphic.height >= 1.5) return "";
  const p = graphic.placement.toLowerCase();
  const top = p.includes("top") || p.includes("upper");
  const bottom = p.includes("bottom") || p.includes("lower");
  const left = p.includes("left");
  const right = p.includes("right");
  if (top && right) return "is-tr";
  if (top && left) return "is-tl";
  if (bottom && right) return "is-br";
  if (bottom && left) return "is-bl";
  return "";
}

function speakerAlignClass(graphic: StyleGuideGraphic): string {
  const p = graphic.placement?.toLowerCase() ?? "";
  if (!p) return "";
  if (p.includes("left split")) return "is-speaker-right";
  if (p.includes("right rail") || p.includes("right split") || p.includes("top right") || p.includes("bottom right")) {
    return "is-speaker-left";
  }
  return "";
}

/** Shows a saved style guide graphic, overlay, sting, intro or outro in the 16:9 stage picture. */
export function GraphicPreview({
  guide,
  graphic,
  playNonce = 0,
  onEnded,
}: {
  guide: StyleGuideRecord;
  graphic: StyleGuideGraphic;
  /** Incremented when the active video graphic is clicked again to replay from the start. */
  playNonce?: number;
  onEnded(): void;
}) {
  const isVideo = isVideoGraphic(guide, graphic);
  const isHtml = !isVideo && isHtmlGraphic(graphic);
  const mediaUrl = graphic.assetId ? computerApi().styleGuideAssetUrl(guide.id, graphic.assetId) : undefined;
  const thumbUrl = computerApi().styleGuideGraphicThumbnailUrl(guide.id, graphic.id, guide.updatedAt);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoFailed, setVideoFailed] = useState(false);
  const [htmlFailed, setHtmlFailed] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [progress, setProgress] = useState(0);
  const [htmlProgress, setHtmlProgress] = useState<number | null>(null);
  const [htmlMoves, setHtmlMoves] = useState(false);
  /** Paused by the editor: the graphic and the footage behind it hold their frame until played again. */
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    setVideoFailed(false);
    setHtmlFailed(false);
    setThumbFailed(false);
    setProgress(0);
    setHtmlProgress(null);
    setHtmlMoves(false);
    setPaused(false);
  }, [guide.id, graphic.id, graphic.assetId, graphic.html]);

  // A second press on the graphic's row plays it again from the start, so it plays even if it was paused.
  useEffect(() => {
    if (playNonce > 0) setPaused(false);
  }, [playNonce]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !isVideo || videoFailed) return;
    const db = graphic.volumeDb ?? -14;
    el.volume = Math.min(1, Math.max(0, dbToLinearGain(db)));
    el.muted = !graphic.hasAudio;
    let raf: number | null = null;
    const tick = () => {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (graphic.duration ?? 0);
      if (dur > 0) setProgress(Math.min(1, Math.max(0, el.currentTime / dur)));
      if (!el.paused && !el.ended) raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (raf === null) raf = requestAnimationFrame(tick);
    };
    el.addEventListener("play", start);
    if (playNonce > 0) {
      try {
        el.currentTime = 0;
      } catch {
        // Ignore if media is not seekable yet.
      }
      setProgress(0);
    }
    const p = el.play?.();
    if (p && typeof p.catch === "function") p.catch(() => undefined);
    if (!el.paused) start();
    return () => {
      el.removeEventListener("play", start);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [isVideo, videoFailed, graphic.hasAudio, graphic.volumeDb, graphic.duration, mediaUrl, playNonce]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !isVideo || videoFailed) return;
    if (paused) {
      el.pause?.();
    } else if (el.paused && !el.ended) {
      const p = el.play?.();
      if (p && typeof p.catch === "function") p.catch(() => undefined);
    }
  }, [paused, isVideo, videoFailed]);

  const opaqueBackdrop = graphic.hasAlpha === false || graphic.kind === "intro" || graphic.kind === "outro";
  const corner = cornerClass(graphic);
  const speakerAlign = opaqueBackdrop ? "" : speakerAlignClass(graphic);
  const backdropMoves = !opaqueBackdrop && guide.previewBackdrop?.kind === "video";
  const canPause = (isVideo && !videoFailed) || (isHtml && !htmlFailed && htmlMoves) || backdropMoves;
  const togglePause = () => {
    if (canPause) setPaused(p => !p);
  };

  return (
    <div
      className={`sg-graphic-stage ${opaqueBackdrop ? "is-opaque" : ""} ${speakerAlign} ${canPause ? "can-pause" : ""} ${paused ? "is-paused" : ""}`.replace(/\s+/g, " ").trim()}
      role="group"
      aria-label={`${graphic.name} preview`}
      onClick={togglePause}
    >
      {!opaqueBackdrop && <PreviewBackdropMedia guide={guide} paused={paused} />}
      {isVideo && mediaUrl && !videoFailed ? (
        <video
          ref={videoRef}
          className="sg-graphic-media"
          src={mediaUrl}
          poster={opaqueBackdrop ? thumbUrl : undefined}
          playsInline
          autoPlay
          muted={!graphic.hasAudio}
          onEnded={onEnded}
          onError={() => setVideoFailed(true)}
        />
      ) : isHtml && !htmlFailed ? (
        <HtmlGraphicPreview
          guide={guide}
          graphic={graphic}
          mode="loop"
          poster={opaqueBackdrop ? thumbUrl : undefined}
          paused={paused}
          onReady={setHtmlMoves}
          onProgress={setHtmlProgress}
          onError={() => setHtmlFailed(true)}
        />
      ) : !thumbFailed ? (
        <img
          className={`sg-graphic-media ${corner ? `sg-graphic-corner ${corner}` : ""}`}
          src={thumbUrl}
          alt={graphic.name}
          onError={() => setThumbFailed(true)}
        />
      ) : (
        <div className="sg-graphic-fallback">
          <span className="sg-graphic-fallback-name">{graphic.name}</span>
          <span className="sg-graphic-fallback-meta">
            {[
              GRAPHIC_KIND_LABEL[graphic.kind],
              graphic.placement,
              graphic.editableText ? "Words change each time" : undefined,
            ].filter(Boolean).join(" · ")}
          </span>
        </div>
      )}
      {((isVideo && !videoFailed) || (isHtml && !htmlFailed && htmlProgress !== null)) && (
        <div className="sg-ab-progress" aria-hidden="true">
          <div
            className="sg-ab-progress-fill"
            style={{ width: `${Math.round((isVideo && !videoFailed ? progress : (htmlProgress ?? 0)) * 100)}%` }}
          />
        </div>
      )}
      {canPause && (
        <button
          type="button"
          className="sg-preview-pause"
          aria-label={paused ? "Play preview" : "Pause preview"}
          title={paused ? "Play" : "Pause"}
          onClick={(e: MouseEvent) => {
            // The picture under it toggles too; one press is one toggle.
            e.stopPropagation();
            togglePause();
          }}
        >
          <Icon name={paused ? "play" : "pause"} size={12} />
        </button>
      )}
    </div>
  );
}
