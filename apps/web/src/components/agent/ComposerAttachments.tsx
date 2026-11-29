import { useEffect, useState } from "react";
import type { PictureMarks, TaskAttachment } from "@scarlet/shared";
import { attachmentIcon, attachmentKind, attachmentUrl, type AttachmentKind } from "../../lib/attachmentKinds";
import { api } from "../../lib/client";
import { clock } from "../../lib/format";
import { markedFramePicture } from "../../lib/markedFrame";
import { rememberMarkedFrame } from "../../lib/markedFramePictures";
import type { PendingAttachment } from "../../stores/attachments";
import type { MarkedFrame } from "../../stores/pictureMarks";
import { MarksDrawing } from "../player/PictureMarks";
import { ImagePreviewModal } from "../ui/ImagePreviewModal";
import { Icon } from "../ui/primitives";

export const NO_FILES: PendingAttachment[] = [];

function AttachmentPreview({ kind, src, onError }: { kind: AttachmentKind; src?: string; onError?(): void }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [src]);
  if (kind === "image" && src && !broken) {
    return <img src={src} alt="" onError={() => { setBroken(true); onError?.(); }} />;
  }
  return <Icon name={attachmentIcon(kind)} size={12} />;
}

/**
 * The files the next message carries, as a line attached to the top of the box, one row each, as the queue's rows
 * read: a thumbnail or file mark, the name, and × to take it off. A file still on its way into the project is dim and
 * says so; one that couldn't be added says why.
 */
export function AttachedFiles({ projectId, files, onRemove, marked, onOpenMarked, onRemoveMarked }: { projectId?: string; files: readonly PendingAttachment[]; onRemove(key: string): void;
  marked?: MarkedFrame; onOpenMarked(frame: MarkedFrame): void; onRemoveMarked(): void }) {
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [brokenKeys, setBrokenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markBroken = (key: string) => setBrokenKeys(prev => prev.has(key) ? prev : new Set([...prev, key]));
  const markedName = marked && `Marked frame ${clock(marked.time)}`;

  const items = files.map(file => {
    const kind = attachmentKind(file.name, file.attachment?.mime ?? file.mime);
    const src = file.previewUrl ?? (projectId && file.attachment ? attachmentUrl(projectId, file.attachment.id) : undefined);
    const previewable = kind === "image" && !!src && file.state !== "failed" && !brokenKeys.has(file.key);
    return { file, kind, src, previewable };
  });
  const previewImages = items.filter(item => item.previewable).map(item => ({ key: item.file.key, src: item.src!, name: item.file.name }));
  const previewIndex = previewKey ? previewImages.findIndex(item => item.key === previewKey) : -1;

  return <>
    <div className="composer-files" role="group" aria-label="Files attached to your message">
      {/* The frame the editor drew on: its picture with the marks, a press on it goes back there to mark more. */}
      {marked && <div className="composer-file is-marked-frame" title={`${markedName} · ${marked.marks.length === 1 ? "1 mark" : `${marked.marks.length} marks`}`}>
        <button type="button" className="composer-marked-frame" onClick={() => onOpenMarked(marked)} aria-label={`${markedName}, mark it again`}>
          <span className="composer-marked-picture" aria-hidden="true">
            {marked.picture && <img src={marked.picture} alt="" />}
            <MarksDrawing marks={marked.marks} />
          </span>
          <span className="composer-file-name">{markedName}</span>
          {marked.marks.length > 1 && <span className="composer-file-state">{marked.marks.length} marks</span>}
        </button>
        <button type="button" className="composer-file-remove" aria-label={`Remove ${markedName}`} title="Remove" onClick={onRemoveMarked}><Icon name="x" size={11} /></button>
      </div>}
      {items.map(({ file, kind, src, previewable }) => (
        <div key={file.key} className={`composer-file is-${file.state}`} data-kind={kind} title={file.error ? `${file.name}: ${file.error}` : file.name}>
          {previewable ? (
            <button type="button" className="composer-file-preview" aria-label={`Preview ${file.name}`} onClick={() => setPreviewKey(file.key)}>
              <span className="composer-file-icon is-thumb">
                <AttachmentPreview kind={kind} src={src} onError={() => markBroken(file.key)} />
              </span>
              <span className="composer-file-name">{file.name}</span>
              {file.state === "adding" && <span className="composer-file-state" role="status">Adding…</span>}
            </button>
          ) : (
            <>
              <span className={kind === "image" && src ? "composer-file-icon is-thumb" : "composer-file-icon"}>
                <AttachmentPreview kind={kind} src={src} onError={() => markBroken(file.key)} />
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

/** Files sent with a chat message, shown as compact image thumbnails or file pills on the request. */
export function MessageAttachments({ projectId, attachments, excludeId }: { projectId: string; attachments?: readonly TaskAttachment[]; excludeId?: string }) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [brokenIds, setBrokenIds] = useState<ReadonlySet<string>>(() => new Set());
  const markBroken = (id: string) => setBrokenIds(prev => prev.has(id) ? prev : new Set([...prev, id]));

  const visible = attachments?.filter(a => a.id !== excludeId) ?? [];
  if (!visible.length) return null;

  const items = visible.map(file => {
    const kind = attachmentKind(file.name, file.mime);
    const src = kind === "image" ? attachmentUrl(projectId, file.id) : undefined;
    const previewable = kind === "image" && !!src && !brokenIds.has(file.id);
    return { file, kind, src, previewable };
  });
  const previewImages = items.filter(item => item.previewable).map(item => ({ id: item.file.id, src: item.src!, name: item.file.name }));
  const previewIndex = previewId ? previewImages.findIndex(item => item.id === previewId) : -1;

  return <>
    <div className="unit-attachments" aria-label="Attached files">
      {items.map(({ file, kind, src, previewable }) => {
        const inner = <>
          <span className={kind === "image" ? "unit-attachment-media" : "unit-attachment-icon"}>
            <AttachmentPreview kind={kind} src={src} onError={() => markBroken(file.id)} />
          </span>
          <span className="unit-attachment-name">{file.name}</span>
        </>;
        if (previewable) {
          return <button key={file.id} type="button" className="unit-attachment is-image is-previewable" data-kind={kind}
            title={file.name} aria-label={`Preview ${file.name}`} onClick={() => setPreviewId(file.id)}>{inner}</button>;
        }
        return <span key={file.id} className={kind === "image" ? "unit-attachment is-image" : "unit-attachment"} data-kind={kind} title={file.name}>{inner}</span>;
      })}
    </div>
    {previewIndex >= 0 && (
      <ImagePreviewModal
        images={previewImages}
        index={previewIndex}
        onIndexChange={i => setPreviewId(previewImages[i]?.id ?? null)}
        onClose={() => setPreviewId(null)}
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
  if (!frame.picture) throw new Error("The marked frame has no picture to send. Mark it again.");
  const picture = await markedFramePicture(frame.picture, frame.marks);
  const { attachment } = await api.uploadAttachment(projectId, new File([picture], `Marked frame ${clock(frame.time).replace(/:/g, ".")}.png`, { type: "image/png" }));
  rememberMarkedFrame(attachment.id, picture);
  return { attachment, marks: { attachmentId: attachment.id, ...where } };
}
