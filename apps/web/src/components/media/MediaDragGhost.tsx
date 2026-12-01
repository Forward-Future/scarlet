import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { clock } from "../../lib/format";
import { useMediaDragStore } from "../../stores/mediaDrag";
import { Icon } from "../ui/primitives";

const KIND_LABEL: Record<MediaAsset["kind"], string> = { video: "Video", audio: "Audio", image: "Image", graphic: "Graphic" };

function thumbTime(m: MediaAsset) {
  return m.duration ? Math.min(1, m.duration / 2) : 0;
}

function assetMeta(m: MediaAsset) {
  if (m.duration) return `${KIND_LABEL[m.kind]} · ${clock(m.duration)}`;
  if (m.width && m.height) return `${KIND_LABEL[m.kind]} · ${m.width}×${m.height}`;
  return KIND_LABEL[m.kind];
}

/** Floating preview pill that follows the pointer while dragging a media asset into the message box. */
export function MediaDragGhost() {
  const active = useMediaDragStore(s => s.active);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [active?.asset.id]);

  if (!active) return null;
  const { asset, x, y, overTarget } = active;
  const hasFrame = (asset.kind === "video" || asset.kind === "image" || asset.kind === "graphic") && !asset.missing && !broken;
  const left = Math.min(Math.max(8, x + 14), Math.max(8, window.innerWidth - 260));
  const top = y > window.innerHeight - 96 ? Math.max(8, y - 54) : Math.min(Math.max(8, y + 14), Math.max(8, window.innerHeight - 60));

  return createPortal(
    <div
      className={overTarget ? "media-drag-ghost is-ready" : "media-drag-ghost"}
      data-media-drag-ghost=""
      aria-hidden="true"
      style={{ transform: `translate3d(${left}px, ${top}px, 0)` }}
    >
      <span className={hasFrame ? "media-drag-ghost-thumb is-frame" : "media-drag-ghost-thumb"}>
        {hasFrame ? (
          <img src={api.frameUrl(asset.id, thumbTime(asset), 160)} alt="" draggable={false} onError={() => setBroken(true)} />
        ) : (
          <Icon name={asset.kind === "audio" ? "audio" : asset.kind === "video" ? "film" : "image"} size={14} />
        )}
      </span>
      <span className="media-drag-ghost-info">
        <span className="media-drag-ghost-name">{asset.name}</span>
        <span className="media-drag-ghost-meta">{overTarget ? "Drop to add to message" : assetMeta(asset)}</span>
      </span>
    </div>,
    document.body,
  );
}
