import { useEffect, useState } from "react";
import type { PictureMarks, TaskAttachment } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { attachmentIcon, attachmentKind, attachmentUrl, rememberAttachmentPreview, type AttachmentKind } from "../../lib/attachmentKinds";
import { api } from "../../lib/client";
import { clock } from "../../lib/format";
import { markedFramePicture } from "../../lib/markedFrame";
import type { PendingAttachment } from "../../stores/attachments";
import type { MarkedFrame } from "../../stores/pictureMarks";
import { useProjectStore } from "../../stores/project";
import { versionFrameUrl } from "../review/thumbs";
import { MarksDrawing } from "../player/PictureMarks";
import { ImagePreviewModal } from "../ui/ImagePreviewModal";
import { Icon } from "../ui/primitives";

export const NO_FILES: PendingAttachment[] = [];
export const NO_MEDIA_IDS: string[] = [];
const NO_MEDIA: MediaAsset[] = [];

// Engine addresses and their credentials change on restart. Only frame coordinates survive with the draft.
function framePicture(projectId: string | undefined, frame: MarkedFrame) {
  if (frame.picture) return frame.picture;
  if (frame.mediaId) return api.frameUrl(frame.mediaId, frame.time, 1280);
  if (projectId && frame.version && frame.format) return versionFrameUrl(projectId, frame.version, frame.format, frame.time, true);
}

function mediaThumbTime(asset: MediaAsset) {
  return asset.duration ? Math.min(1, asset.duration / 2) : 0;
}

function mediaAttachmentKind(asset: MediaAsset): AttachmentKind {
  return asset.kind === "video" ? "video" : asset.kind === "audio" ? "audio" : "image";
}

function mediaPreview({ key, asset, src, fullSrc, detail }: {
  key: string; asset: MediaAsset; src?: string; fullSrc?: string; detail?: string;
}) {
  const { width, height, name } = asset;
  return { key, src: fullSrc!, name, detail, thumbnail: src && width && height ? { src, width, height } : undefined };
}

function mediaDetail(asset: MediaAsset): string | undefined {
  if (asset.missing) return "File missing";
  if (asset.duration) return clock(asset.duration);
  if (asset.width && asset.height) return `${asset.width}×${asset.height}`;
  return undefined;
}

function AttachmentPreview({ kind, src, allowVideoFrame, onError }: { kind: AttachmentKind; src?: string; allowVideoFrame?: boolean; onError?(): void }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [src]);
  if ((kind === "image" || (allowVideoFrame && kind === "video")) && src && !broken) {
    return <img src={src} alt="" draggable={false} onError={() => { setBroken(true); onError?.(); }} />;
  }
  return <Icon name={attachmentIcon(kind)} size={12} />;
}

/**
 * The files and project media assets the next message carries, as a line attached to the top of the box, one row each,
 * as the queue's rows read: a thumbnail or file mark, the name, and × to take it off. A file still on its way into the
 * project is dim and says so; one that couldn't be added says why.
 */
export function AttachedFiles({ projectId, files, media = NO_MEDIA, onRemove, onRemoveMedia, marked, onOpenMarked, onRemoveMarked }: { projectId?: string; files: readonly PendingAttachment[]; media?: readonly MediaAsset[]; onRemove(key: string): void; onRemoveMedia?(id: string): void;
  marked?: MarkedFrame; onOpenMarked(frame: MarkedFrame): void; onRemoveMarked(): void }) {
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [brokenKeys, setBrokenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markBroken = (key: string) => setBrokenKeys(prev => prev.has(key) ? prev : new Set([...prev, key]));
  const markedPicture = marked && framePicture(projectId, marked);
  const markedName = marked && `Marked frame ${clock(marked.time)}`;

  const fileItems = files.map(file => {
    const kind = attachmentKind(file.name, file.attachment?.mime ?? file.mime);
    const src = file.previewUrl ?? (projectId && file.attachment ? attachmentUrl(projectId, file.attachment.id) : undefined);
    const key = `file:${file.key}`;
    const previewable = kind === "image" && !!src && file.state !== "failed" && !brokenKeys.has(key);
    return { key, file, kind, src, previewable };
  });
  const mediaItems = media.map(asset => {
    const kind = mediaAttachmentKind(asset);
    const hasFrame = (asset.kind === "video" || asset.kind === "image" || asset.kind === "graphic") && !asset.missing;
    const key = `media:${asset.id}`;
    const src = hasFrame ? api.frameUrl(asset.id, mediaThumbTime(asset), 160) : undefined;
    const fullSrc = hasFrame && kind === "image" ? api.frameUrl(asset.id, 0, 1920) : undefined;
    const previewable = kind === "image" && !!fullSrc && !brokenKeys.has(key);
    return { key, asset, kind, src, fullSrc, detail: mediaDetail(asset), previewable, hasThumb: !!src && !brokenKeys.has(key) };
  });
  const previewImages = [
    ...mediaItems.filter(item => item.previewable).map(mediaPreview),
    ...fileItems.filter(item => item.previewable).map(item => ({ key: item.key, src: item.src!, name: item.file.name })),
  ];
  const previewIndex = previewKey ? previewImages.findIndex(item => item.key === previewKey) : -1;

  return <>
    <div className="composer-files" role="group" aria-label="Files attached to your message">
      {/* The frame the editor drew on: its picture with the marks, a press on it goes back there to mark more. */}
      {marked && <div className="composer-file is-marked-frame" title={`${markedName} · ${marked.marks.length === 1 ? "1 mark" : `${marked.marks.length} marks`}`}>
        <button type="button" className="composer-marked-frame" onClick={() => onOpenMarked(marked)} aria-label={`${markedName}, mark it again`}>
          <span className="composer-marked-picture" aria-hidden="true">
            {markedPicture && <img src={markedPicture} alt="" />}
            <MarksDrawing marks={marked.marks} />
          </span>
          <span className="composer-file-name">{markedName}</span>
          {marked.marks.length > 1 && <span className="composer-file-state">{marked.marks.length} marks</span>}
        </button>
        <button type="button" className="composer-file-remove" aria-label={`Remove ${markedName}`} title="Remove" onClick={onRemoveMarked}><Icon name="x" size={11} /></button>
      </div>}
      {mediaItems.map(({ key, asset, kind, src, detail, previewable, hasThumb }) => (
        <div key={key} className="composer-file is-ready is-media" data-kind={kind} data-media-id={asset.id} title={detail ? `${asset.name} · ${detail}` : asset.name}>
          {previewable ? (
            <button type="button" className="composer-file-preview" aria-label={`Preview ${asset.name}`} onClick={() => setPreviewKey(key)}>
              <span className={hasThumb ? "composer-file-icon is-thumb" : "composer-file-icon"}>
                <AttachmentPreview kind={kind} src={src} allowVideoFrame onError={() => markBroken(key)} />
              </span>
              <span className="composer-file-name">{asset.name}</span>
              {detail && <span className="composer-file-state">{detail}</span>}
            </button>
          ) : (
            <>
              <span className={hasThumb ? "composer-file-icon is-thumb" : "composer-file-icon"}>
                <AttachmentPreview kind={kind} src={src} allowVideoFrame onError={() => markBroken(key)} />
              </span>
              <span className="composer-file-name">{asset.name}</span>
              {detail && <span className={asset.missing ? "composer-file-state is-bad" : "composer-file-state"}>{detail}</span>}
            </>
          )}
          {onRemoveMedia && <button type="button" className="composer-file-remove" aria-label={`Remove ${asset.name}`} title="Remove" onClick={() => onRemoveMedia(asset.id)}><Icon name="x" size={11} /></button>}
        </div>
      ))}
      {fileItems.map(({ key, file, kind, src, previewable }) => (
        <div key={file.key} className={`composer-file is-${file.state}`} data-kind={kind} title={file.error ? `${file.name}: ${file.error}` : file.name}>
          {previewable ? (
            <button type="button" className="composer-file-preview" aria-label={`Preview ${file.name}`} onClick={() => setPreviewKey(key)}>
              <span className="composer-file-icon is-thumb">
                <AttachmentPreview kind={kind} src={src} onError={() => markBroken(key)} />
              </span>
              <span className="composer-file-name">{file.name}</span>
              {file.state === "adding" && <span className="composer-file-state" role="status">Adding…</span>}
            </button>
          ) : (
            <>
              <span className={kind === "image" && src ? "composer-file-icon is-thumb" : "composer-file-icon"}>
                <AttachmentPreview kind={kind} src={src} onError={() => markBroken(key)} />
              </span>
              <span className="composer-file-name">{file.name}</span>
              {file.state === "adding" && <span className="composer-file-state" role="status">Adding…</span>}
              {file.state === "failed" && <span className="composer-file-state is-bad" role="alert">{file.error ?? "Couldn’t add it"}</span>}
            </>
          )}
          <button type="button" className="composer-file-remove" aria-label={`Remove ${file.name}`} title="Remove" onClick={() => onRemove(file.key)}><Icon name="x" size={11} /></button>
        </div>
      ))}
    </div>
    {previewIndex >= 0 && (
      <ImagePreviewModal
        images={previewImages}
        index={previewIndex}
        onIndexChange={i => setPreviewKey(previewImages[i]?.key ?? null)}
        onClose={() => setPreviewKey(null)}
      />
    )}
  </>;
}

/** Files and project media sent with a chat message, shown as compact thumbnails or icon pills on the request. */
export function MessageAttachments({ projectId, attachments, mediaIds, excludeId }: { projectId: string; attachments?: readonly TaskAttachment[]; mediaIds?: readonly string[]; excludeId?: string }) {
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [brokenKeys, setBrokenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markBroken = (key: string) => setBrokenKeys(prev => prev.has(key) ? prev : new Set([...prev, key]));
  const projectMedia = useProjectStore(s => mediaIds?.length ? s.current?.media : undefined);

  const visibleFiles = attachments?.filter(a => a.id !== excludeId) ?? [];
  const visibleMedia = mediaIds?.length
    ? mediaIds.map(id => projectMedia?.find(m => m.id === id) ?? ({ id, kind: "video" as const, name: id, path: "", hash: "" }))
    : [];
  if (!visibleFiles.length && !visibleMedia.length) return null;

  const mediaItems = visibleMedia.map(asset => {
    const kind = mediaAttachmentKind(asset);
    const key = `media:${asset.id}`;
    const hasFrame = (asset.kind === "video" || asset.kind === "image" || asset.kind === "graphic") && !asset.missing && !!asset.path;
    const src = hasFrame ? api.frameUrl(asset.id, mediaThumbTime(asset), 120) : undefined;
    const fullSrc = hasFrame && kind === "image" ? api.frameUrl(asset.id, 0, 1920) : undefined;
    const hasThumb = !!src && !brokenKeys.has(key);
    const previewable = kind === "image" && !!fullSrc && !brokenKeys.has(key);
    return { key, asset, kind, src, fullSrc, hasThumb, previewable };
  });
  const fileItems = visibleFiles.map(file => {
    const kind = attachmentKind(file.name, file.mime);
    const key = `file:${file.id}`;
    const src = kind === "image" ? attachmentUrl(projectId, file.id) : undefined;
    const previewable = kind === "image" && !!src && !brokenKeys.has(key);
    return { key, file, kind, src, previewable };
  });
  const previewImages = [
    ...mediaItems.filter(item => item.previewable).map(mediaPreview),
    ...fileItems.filter(item => item.previewable).map(item => ({ key: item.key, src: item.src!, name: item.file.name })),
  ];
  const previewIndex = previewKey ? previewImages.findIndex(item => item.key === previewKey) : -1;

  return <>
    <div className="unit-attachments" aria-label="Attached files">
      {mediaItems.map(({ key, asset, kind, src, hasThumb, previewable }) => {
        const inner = <>
          <span className={hasThumb ? "unit-attachment-media" : "unit-attachment-icon"}>
            <AttachmentPreview kind={kind} src={src} allowVideoFrame onError={() => markBroken(key)} />
          </span>
          <span className="unit-attachment-name">{asset.name}</span>
        </>;
        const cls = `unit-attachment is-media${hasThumb ? " is-image" : ""}${previewable ? " is-previewable" : ""}`;
        if (previewable) {
          return <button key={key} type="button" className={cls} data-kind={kind} data-media-id={asset.id}
            title={asset.name} aria-label={`Preview ${asset.name}`} onClick={() => setPreviewKey(key)}>{inner}</button>;
        }
        return <span key={key} className={cls} data-kind={kind} data-media-id={asset.id} title={asset.name}>{inner}</span>;
      })}
      {fileItems.map(({ key, file, kind, src, previewable }) => {
        const inner = <>
          <span className={kind === "image" ? "unit-attachment-media" : "unit-attachment-icon"}>
            <AttachmentPreview kind={kind} src={src} onError={() => markBroken(key)} />
          </span>
          <span className="unit-attachment-name">{file.name}</span>
        </>;
        if (previewable) {
          return <button key={file.id} type="button" className="unit-attachment is-image is-previewable" data-kind={kind}
            title={file.name} aria-label={`Preview ${file.name}`} onClick={() => setPreviewKey(key)}>{inner}</button>;
        }
        return <span key={file.id} className={kind === "image" ? "unit-attachment is-image" : "unit-attachment"} data-kind={kind} title={file.name}>{inner}</span>;
      })}
    </div>
    {previewIndex >= 0 && (
      <ImagePreviewModal
        images={previewImages}
        index={previewIndex}
        onIndexChange={i => setPreviewKey(previewImages[i]?.key ?? null)}
        onClose={() => setPreviewKey(null)}
      />
    )}
  </>;
}

/**
 * The marked frame on its way out with a message: its picture with the marks on it saved as one of the message's files,
 * and the marks themselves, so the model has both what the editor drew and where. A frame the engine can't give
 * stops the message, which says why and stays in the box.
 */
export async function sendMarks(projectId: string, frame: MarkedFrame): Promise<{ attachment: TaskAttachment; marks: PictureMarks }> {
  const where = { time: frame.time, ...(frame.version && { version: frame.version }), ...(frame.mediaId && { mediaId: frame.mediaId }), marks: frame.marks };
  const source = framePicture(projectId, frame);
  if (!source) throw new Error("The marked frame has no picture to send. Mark it again.");
  const picture = await markedFramePicture(source, frame.marks);
  const { attachment } = await api.uploadAttachment(projectId, new File([picture], `Marked frame ${clock(frame.time).replace(/:/g, ".")}.png`, { type: "image/png" }));
  if (typeof URL.createObjectURL === "function") rememberAttachmentPreview(projectId, attachment.id, URL.createObjectURL(picture));
  return { attachment, marks: { attachmentId: attachment.id, ...where } };
}
