import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MediaFolderPath, type MediaAsset } from "@scarlet/timeline";
import { api, errorMessage } from "../../lib/client";
import { plural } from "../../lib/format";
import { visibleName } from "../../lib/fileName";
import { isComposing } from "../../lib/hotkeys";
import { trackSave } from "../../lib/pendingSaves";
import { useProjectStore } from "../../stores/project";
import { ConfirmDialog, Icon, InlineError } from "../ui/primitives";
import { TipButton } from "../ui/TipButton";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import type { MediaFolder } from "./mediaFolderIndex";
import "./mediaFolders.css";

type Location = { projectId: string; folder: string; folders: MediaFolder[] };
export function MediaFolders({ projectId, folder, folders, onOpen, header, compact, editable, children }: Location & {
  onOpen(path: string): void; header?: HTMLElement | null; compact?: boolean; editable: boolean; children?: React.ReactNode;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<MediaFolder>();
  const crumbs = folder ? folder.split("/") : [];
  const entries = folders.filter(f => f.parent === folder);
  const destination = [folder, draft?.trim()].filter(Boolean).join("/");
  const save = useProjectStore(s => s.updateProject);
  const create = async () => {
    if (busy || !draft?.trim()) return;
    if (draft.includes("/") || !MediaFolderPath.safeParse(destination).success) return setError("Use a short folder name without path separators.");
    if (folders.some(f => f.path === destination)) return setError("This folder already exists.");
    setBusy(true);
    try {
      await save({ mediaFolder: { action: "create", folder: destination } }, projectId);
      setDraft(null);
      onOpen(destination);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const begin = () => { setError(""); setDraft(""); };
  const start = editable && <button type="button" className="media-new-folder" title="New folder"
    onClick={begin}><Icon name="plus" size={13} /> New folder</button>;
  return <>
    {folder || folders.length ? <div className="media-folder-bar">
      <nav aria-label="Current media folder">
        <button type="button" aria-current={!folder ? "page" : undefined} onClick={() => onOpen("")}>All media</button>
        {crumbs.map((name, index) => <Fragment key={index}>
          <Icon name="chevron" size={11} />
          <button type="button" aria-current={index === crumbs.length - 1 ? "page" : undefined} title={name}
            onClick={() => onOpen(crumbs.slice(0, index + 1).join("/"))}><bdi>{name}</bdi></button>
        </Fragment>)}
      </nav>
      {start}
    </div> : header && editable ? createPortal(compact
      ? <TipButton className="btn-icon" tip="New folder" onClick={begin}><Icon name="folder-plus" size={17} /></TipButton>
      : start, header) : null}
    {children}
    {(entries.length > 0 || draft !== null) && <div className="media-folders">
      {draft !== null && <form data-escape-owner onSubmit={event => { event.preventDefault(); void create(); }}>
        <Icon name="folder" size={16}/>
        <input autoFocus type="text" maxLength={255} placeholder="Folder name" aria-label="Folder name" value={draft} disabled={busy}
          onChange={event => { setDraft(event.currentTarget.value); setError(""); }} onKeyDown={event => {
            if (event.key === "Escape" && !isComposing(event)) { event.preventDefault(); event.stopPropagation(); setDraft(null); setError(""); }
          }} />
        <button type="button" className="btn-quiet" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>Cancel</button>
        <button type="submit" disabled={busy || !draft.trim()} className="btn-ghost">Create</button>
      </form>}
      {entries.map(entry => <div key={entry.path} className="media-folder-row">
        <button type="button" className="media-folder-item" onClick={() => onOpen(entry.path)}>
          <Icon name="folder" size={17}/><bdi>{entry.name}</bdi>
          <small>{plural(entry.count, "file")}</small><Icon name="chevron" size={12}/>
        </button>
        {editable && !entry.count && !folders.some(f => f.parent === entry.path) && <button type="button" className="media-folder-remove"
          aria-label={"Remove folder " + entry.name} title="Remove empty folder" onClick={() => setRemove(entry)}><Icon name="x" size={12}/></button>}
      </div>)}
    </div>}
    <InlineError>{error}</InlineError>
    {remove && <ConfirmDialog open title={"Remove “" + remove.name + "”?"} confirmLabel="Remove" onClose={() => setRemove(undefined)}
      body="This only removes the empty folder from Media." onConfirm={() => save({ mediaFolder: { action: "remove", folder: remove.path } }, projectId)} />}
  </>;
}

async function organize(projectId: string, id: string, body: Parameters<typeof api.organizeMedia>[2]) {
  const { media } = await trackSave(api.organizeMedia(projectId, id, body));
  const store = useProjectStore.getState();
  if (store.current?.id !== projectId) return;
  if (media) store.upsertMedia(projectId, media);
  else store.applyEvent({ type: "media.removed", projectId, mediaId: id });
}

export function MediaFileActions({ projectId, file, folders }: { projectId: string; file: MediaAsset; folders: MediaFolder[] }) {
  const [action, setAction] = useState<"menu" | "move" | "remove">();
  const [target, setTarget] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (action !== "menu") return;
    const close = (event: Event) => {
      const to = event.target as Node;
      // The confirmation takes focus during layout, before this menu's effect is cleaned up.
      if (menu.current && !trigger.current?.contains(to) && !menu.current.contains(to)) setAction(undefined);
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("focusin", close, true);
    return () => { window.removeEventListener("pointerdown", close, true); window.removeEventListener("focusin", close, true); };
  }, [action]);
  if (file.status === "failed" || file.kind === "graphic" || (file.provenance && file.provenance.by !== "human")) return null;
  const name = visibleName(file.name);
  const options = action === "move" ? [{ label: "All media", value: "" }, ...folders.map(f => ({ label: f.path, value: f.path }))]
    .filter(option => option.value !== (file.folder ?? "")) : [];
  return <div className="media-file-actions" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}
    onKeyDown={e => { if (action === "menu" && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAction(undefined); trigger.current?.focus(); } }}>
    <button type="button" ref={trigger} className="media-file-options" title="File options" aria-label={"Options for " + name}
      aria-expanded={action === "menu"} onClick={() => setAction(action === "menu" ? undefined : "menu")}><Icon name="more" size={15}/></button>
    {action === "menu" && <div className="media-file-menu" data-escape-owner ref={menu}>
      {folders.length > 0 && <button type="button" onClick={() => { setTarget(file.folder ? "" : folders[0]!.path); setAction("move"); }}>
        <Icon name="folder"/>Move to folder…
      </button>}
      <button type="button" onClick={() => setAction("remove")}><Icon name="x"/>Remove from project…</button>
    </div>}
    {action === "move" && <ConfirmDialog open title={"Move “" + name + "”"} confirmLabel="Move" onClose={() => setAction(undefined)}
      body={<PreferenceSelect label="Move to folder" options={options} value={target} onChange={setTarget} searchable={options.length > 12} />}
      onConfirm={() => organize(projectId, file.id, { action: "move", folder: target || null })} />}
    {action === "remove" && <ConfirmDialog open title={"Remove “" + name + "”?"} confirmLabel="Remove" onClose={() => setAction(undefined)}
      body="The file stays on disk. You can restore it from Removed files in Media."
      onConfirm={() => organize(projectId, file.id, { action: "remove", name: file.name })} />}
  </div>;
}

export function RemovedMedia({ projectId, mediaCount }: { projectId: string; mediaCount: number }) {
  const [files, setFiles] = useState<Array<{ id: string; name: string }>>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const previousCount = useRef(mediaCount);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    // A drop can import hundreds of files. Only a removal needs a fresh list.
    if (mediaCount < previousCount.current) refresh(value => value + 1);
    previousCount.current = mediaCount;
  }, [mediaCount]);
  useEffect(() => {
    const controller = new AbortController();
    void api.removedMedia(projectId, controller.signal).then(result => {
      if (!controller.signal.aborted) { setFiles(result.files); setError(""); }
    }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [projectId, revision]);
  const restore = async (id: string) => {
    setBusy(true); setError("");
    try {
      await organize(projectId, id, { action: "restore" });
      setFiles(previous => previous.filter(file => file.id !== id));
    }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  return <>
    {files.length > 0 && <details className="media-removed">
      <summary className="fold"><Icon name="chevron" size={12} /><span>Removed files · {files.length}</span></summary>
      {files.map(file => <div key={file.id}><bdi className="min-w-0 flex-1 truncate">{visibleName(file.name)}</bdi>
        <button type="button" className="simple-link" disabled={busy} onClick={() => void restore(file.id)}>Restore</button></div>)}
    </details>}
    <InlineError>{error}</InlineError>
  </>;
}
