import { useState } from "react";
import type { ProjectReference } from "@scarlet/timeline";
import { ConfirmDialog, Icon, InlineError } from "../components/ui/primitives";
import { activeDevice } from "../lib/client";
import { visibleName } from "../lib/fileName";
import { useAttachmentsStore } from "../stores/attachments";
import { draftPartKey } from "../stores/draftParts";
import { useProjectStore } from "../stores/project";
import { useUiStore } from "../stores/ui";
import { removeProjectReference } from "./projectReferencesApi";

export function ProjectReferences({ projectId, folder }: { projectId: string; folder: string }) {
  const files = useProjectStore(state => state.current?.project.referenceFiles);
  const draft = useUiStore(state => draftPartKey(projectId, state.draftOwner));
  const pending = useAttachmentsStore(state => state.byProject[draft]);
  const [removing, setRemoving] = useState<ProjectReference>();
  const [error, setError] = useState("");
  const visible = files?.filter(file => (file.folder ?? "") === folder);
  if (!visible?.length) return null;
  const attach = (file: ProjectReference) => {
    const added = useAttachmentsStore.getState().addReference(projectId, file);
    setError(added ? "" : "Remove a file from the message first.");
    if (added) useUiStore.getState().focusComposer();
  };
  return <section className="media-section">
    <header className="media-section-head">
      <div className="media-section-title"><span>References</span><span className="media-section-count">{visible.length}</span></div>
    </header>
    <ul className="divide-y divide-seam">
      {visible.map(file => {
        const attached = pending?.some(row => row.attachment?.id === file.id);
        const name = visibleName(file.name);
        return <li key={file.id} className="group flex items-center gap-2">
          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 py-2 text-[13px] text-muted hover:text-fg"
            aria-label={attached ? `${name} attached` : `Attach ${name} to message`} title={attached ? "Attached to message" : "Attach to message"}
            onClick={() => attach(file)}>
            <Icon name="file" size={15} /><bdi className="min-w-0 flex-1 truncate text-left text-fg">{name}</bdi>
            <Icon name={attached ? "check" : "paperclip"} size={14} />
          </button>
          {!activeDevice && <button type="button" className="btn-icon opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
            title="Remove from Media" aria-label={`Remove ${name} from Media`} onClick={() => setRemoving(file)}><Icon name="x" size={13} /></button>}
        </li>;
      })}
    </ul>
    <InlineError>{error}</InlineError>
    {removing && <ConfirmDialog open title={`Remove “${visibleName(removing.name)}”?`} confirmLabel="Remove" onClose={() => setRemoving(undefined)}
      body="The original file and any messages that use it will stay as they are." onConfirm={() => removeProjectReference(projectId, removing.id)} />}
  </section>;
}
