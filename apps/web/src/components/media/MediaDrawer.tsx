import { lazy, Suspense, useEffect, useState } from "react";
import { useMediaDragStore } from "../../stores/mediaDrag";
import { Drawer, Loading } from "../ui/primitives";
import { MediaDragGhost } from "./MediaDragGhost";
import { Dropzone, type useUploader } from "./UploadDropzone";

const MediaPage = lazy(async () => ({ default: (await import("../../pages/MediaPage")).MediaPage }));

export function MediaDrawer({ uploads, notice, notesMode, openId, hasCut, cutDuration, onBackToEdit, onPlay, onClose }: {
  uploads: ReturnType<typeof useUploader>;
  notice?: string;
  /** Opening a video or sound file watches it in Notes mode (the three-column layout). */
  notesMode?: boolean;
  /** The file open in Notes mode now. */
  openId?: string;
  hasCut?: boolean;
  cutDuration?: number;
  onBackToEdit?(): void;
  onPlay(id: string): void;
  onClose(): void;
}) {
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  useEffect(() => () => useMediaDragStore.getState().cancel(), []);
  return <>
    <Drawer open modal={false} dismissOutsideIgnore=".simple-thread, [data-media-toggle], [data-media-drag-ghost]" title="Media" width={600} onClose={onClose}
      headerAction={<div ref={setHeaderSlot} className="drawer-head-actions flex items-center gap-2" />}
      wrapContents={contents => (
        <Dropzone className="flex flex-1 min-h-0 flex-col" label="Drop to add files" notice={notice}
          onFiles={uploads.start} onPaths={uploads.startPaths}>
          {contents}
        </Dropzone>
      )}>
      <Suspense fallback={<Loading label="Opening media…" />}>
        <MediaPage uploads={uploads} notesMode={notesMode} openId={openId} hasCut={hasCut} cutDuration={cutDuration}
          onBackToEdit={onBackToEdit} headerSlot={headerSlot} inDrawer onPlay={onPlay} />
      </Suspense>
    </Drawer>
    <MediaDragGhost />
  </>;
}
