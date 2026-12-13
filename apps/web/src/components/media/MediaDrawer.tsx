import { useEffect, useState } from "react";
import { MediaPage } from "../../pages/MediaPage";
import { useMediaDragStore } from "../../stores/mediaDrag";
import { Drawer } from "../ui/primitives";
import { MediaDragGhost } from "./MediaDragGhost";
import { Dropzone, type useUploader } from "./UploadDropzone";

export function MediaDrawer({ uploads, notice, openId, onPlay, onClose }: {
  uploads: ReturnType<typeof useUploader>;
  notice?: string;
  /** The file open in Notes mode now. */
  openId?: string;
  onPlay(id: string): void;
  onClose(): void;
}) {
  const [folder, setFolder] = useState("");
  const [folderSlot, setFolderSlot] = useState<HTMLSpanElement | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  useEffect(() => () => useMediaDragStore.getState().cancel(), []);
  return <>
    <Drawer open modal={false} dismissOutsideIgnore="[data-media-toggle], [data-media-drag-ghost]" title="Media" width={600} onClose={onClose}
      headerAction={<div ref={setHeaderSlot} className="drawer-head-actions flex flex-wrap items-center justify-end gap-1">
        <span className="contents" ref={setFolderSlot} />
      </div>}
      wrapContents={contents => (
        <Dropzone className="flex flex-1 min-h-0 flex-col" label="Drop to add files" notice={notice}
          onPaths={folder ? paths => uploads.startPaths(paths, { folder }) : uploads.startPaths}>
          {contents}
        </Dropzone>
      )}>
      <MediaPage folder={folder} onFolder={setFolder} uploads={uploads} openId={openId} headerSlot={headerSlot} folderSlot={folderSlot} inDrawer onPlay={onPlay} />
    </Drawer>
    <MediaDragGhost />
  </>;
}
