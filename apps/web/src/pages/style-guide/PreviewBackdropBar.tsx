import { useState } from "react";
import type { StyleGuideRecord } from "@scarlet/shared";
import { Icon, InlineError, Spinner } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop, isDesktop } from "../../lib/desktop";
import { ExistingVideoBackdropModal } from "./ExistingVideoBackdropModal";
import { formatPreviewTime } from "./PreviewBackdropMedia";

const ACCEPT_PREVIEW_MEDIA = "image/*,video/*,.mp4,.mov,.webm,.mkv,.m4v,.png,.jpg,.jpeg,.webp,.heic";

/**
 * Quiet monochrome bar beneath the design preview stage letting the editor upload their own
 * photo or video, pull a clip/frame from an existing Scarlet video, or reset back to the default studio.
 */
export function PreviewBackdropBar({
  guide,
  disabled,
  onBackdropChanged,
}: {
  guide: StyleGuideRecord;
  disabled: boolean;
  onBackdropChanged(updated: StyleGuideRecord, changed: "set" | "clear"): void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const backdrop = guide.previewBackdrop;

  const uploadSource = async (source: File | { path: string }) => {
    setBusy(true);
    setErr(null);
    try {
      const res = await computerApi().setStyleGuidePreviewBackdrop(
        guide.id,
        source,
        source instanceof File ? source.name : undefined,
      );
      onBackdropChanged(res.styleGuide, "set");
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const pickUpload = async () => {
    if (disabled || busy) return;
    setErr(null);
    if (isDesktop()) {
      const picked = await desktop.pickFile("Choose an image or video for the design preview").catch(() => null);
      if (picked) void uploadSource({ path: picked });
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ACCEPT_PREVIEW_MEDIA;
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) void uploadSource(file);
    }, { once: true });
    input.click();
  };

  const resetBackdrop = async () => {
    if (disabled || busy || !backdrop) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await computerApi().clearStyleGuidePreviewBackdrop(guide.id);
      onBackdropChanged(res.styleGuide, "clear");
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const thumbUrl = backdrop
    ? computerApi().styleGuidePreviewBackdropUrl(guide.id, "poster", backdrop.updatedAt)
    : undefined;
  const detailBits = backdrop
    ? [
        backdrop.kind === "video" ? "Video loop" : "Photo",
        backdrop.sourceTime !== undefined ? formatPreviewTime(backdrop.sourceTime) : undefined,
      ].filter(Boolean).join(" · ")
    : undefined;

  return (
    <div className="sg-backdrop-bar-wrap">
      <div className="sg-backdrop-bar" role="region" aria-label="Preview footage">
        <div className="sg-backdrop-status">
          {busy ? (
            <>
              <Spinner className="size-3 shrink-0" />
              <span className="sg-backdrop-label">Preparing preview footage…</span>
            </>
          ) : backdrop && thumbUrl ? (
            <>
              <span className="sg-backdrop-thumb" aria-hidden="true">
                <img src={thumbUrl} alt="" />
              </span>
              <span className="sg-backdrop-label" title={backdrop.name}>{backdrop.name}</span>
              {detailBits && <span className="sg-backdrop-meta tnum">{detailBits}</span>}
            </>
          ) : (
            <>
              <Icon name="film" size={12} />
              <span className="sg-backdrop-label is-default">Default studio preview</span>
            </>
          )}
        </div>

        <div className="sg-backdrop-actions">
          <button
            type="button"
            className="sg-backdrop-btn"
            disabled={disabled || busy}
            title="Upload your own photo or video to use in the design preview"
            onClick={() => void pickUpload()}
          >
            <Icon name="upload" size={11} />
            <span>Upload</span>
          </button>
          <button
            type="button"
            className="sg-backdrop-btn"
            disabled={disabled || busy}
            title="Pull a clip or frame from an existing Scarlet video"
            onClick={() => { setErr(null); setPickerOpen(true); }}
          >
            <Icon name="film" size={11} />
            <span>Get from existing video</span>
          </button>
          {backdrop && (
            <button
              type="button"
              className="sg-backdrop-btn is-reset"
              disabled={disabled || busy}
              aria-label="Reset preview footage to default"
              title="Reset to default studio"
              onClick={() => void resetBackdrop()}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
      </div>
      <InlineError>{err}</InlineError>

      <ExistingVideoBackdropModal
        open={pickerOpen}
        guideId={guide.id}
        currentProjectId={backdrop?.sourceProjectId}
        currentMediaId={backdrop?.sourceMediaId}
        currentTime={backdrop?.sourceTime}
        onClose={() => setPickerOpen(false)}
        onApplied={updated => onBackdropChanged(updated, "set")}
        onUploadInstead={() => void pickUpload()}
      />
    </div>
  );
}
