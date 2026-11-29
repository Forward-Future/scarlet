import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { DialogSurface, Icon } from "./primitives";

export interface PreviewImage {
  src: string;
  name: string;
  detail?: string;
}

/**
 * Full-size modal preview for an image attached to chat or staged in the message box.
 * Portals to document.body and stops pointer/click bubbling so interactions inside the modal
 * never leak to enclosing chat rows.
 */
export function ImagePreviewModal({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  images: readonly PreviewImage[];
  index: number;
  onIndexChange?(index: number): void;
  onClose(): void;
}) {
  const titleId = useId();
  const [broken, setBroken] = useState(false);
  const current = index >= 0 && index < images.length ? images[index] : undefined;

  useEffect(() => {
    setBroken(false);
  }, [current?.src]);

  if (!current) return null;

  const total = images.length;
  const hasPrev = total > 1 && index > 0;
  const hasNext = total > 1 && index < total - 1;
  const step = (delta: number) => {
    if (!onIndexChange) return;
    const next = index + delta;
    if (next >= 0 && next < total) onIndexChange(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (total <= 1 || !onIndexChange) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      step(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      step(1);
    }
  };

  return createPortal(
    <div
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
    >
      <DialogSurface
        onDismiss={onClose}
        focusSelf
        aria-labelledby={titleId}
        className="image-preview-dialog"
        onKeyDown={onKeyDown}
      >
        <div className="image-preview-head">
          <div className="image-preview-title-wrap">
            <h2 id={titleId} className="image-preview-title" title={current.name}>
              {current.name}
            </h2>
            {current.detail && <span className="image-preview-detail">{current.detail}</span>}
          </div>
          <div className="image-preview-actions">
            {total > 1 && onIndexChange && (
              <div className="image-preview-nav" role="group" aria-label="Switch image">
                <button
                  type="button"
                  className="btn-icon image-preview-nav-btn"
                  disabled={!hasPrev}
                  aria-label="Previous image"
                  title="Previous image (←)"
                  onClick={() => step(-1)}
                >
                  <span className="image-preview-chev-left"><Icon name="chevron" size={13} /></span>
                </button>
                <span className="image-preview-count" aria-live="polite">
                  {index + 1} of {total}
                </span>
                <button
                  type="button"
                  className="btn-icon image-preview-nav-btn"
                  disabled={!hasNext}
                  aria-label="Next image"
                  title="Next image (→)"
                  onClick={() => step(1)}
                >
                  <Icon name="chevron" size={13} />
                </button>
              </div>
            )}
            <button
              type="button"
              data-close
              className="btn-icon"
              aria-label="Close"
              title="Close (Esc)"
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
        <div className="image-preview-stage">
          {broken ? (
            <div className="image-preview-broken" role="status">
              <Icon name="image" size={20} />
              <span>Couldn’t load image.</span>
            </div>
          ) : (
            <img
              className="image-preview-img"
              src={current.src}
              alt={current.name}
              onError={() => setBroken(true)}
            />
          )}
        </div>
      </DialogSurface>
    </div>,
    document.body,
  );
}
