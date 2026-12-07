import type { DeviceIdentity } from "@scarlet/shared";
import type { Project } from "@scarlet/timeline";
import { projectAddress } from "../../lib/deviceScope";
import { addDeviceFiles } from "./deviceProjects";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { computerChoice } from "../../components/ui/ComputerIcon";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { clientForDevice, errorMessage, IS_DESKTOP } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";
import { bestVideoFormat, matchFirstClip } from "../../lib/firstClipFormat";
import { ACCEPTED_MEDIA, MEDIA_FORMAT_HINT } from "../../lib/upload";
import { newProjectDefaults, useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { Dropzone, enqueueImports, filename, type ImportSource } from "../../components/media/UploadDropzone";
import { importRemoteVideos, RemoteLibraryVideos, type RemoteVideoItem, type SelectedRemoteVideo } from "../../components/media/RemoteLibraryVideos";
import { Field, Icon, InlineError, Modal, Spinner } from "../../components/ui/primitives";

/** One file chosen twice is listed once: a path is itself, a browser file its name, size and date. */
const sourceKey = (source: ImportSource) => typeof source === "string" ? source : `${source.name}:${source.size}:${source.lastModified}`;
/** A project is named for its first video until the editor names it. */
const nameStem = (fileName: string) => fileName.replace(/\.[^.]+$/, "") || "Untitled project";
const nameFrom = (sources: ImportSource[], remote: readonly SelectedRemoteVideo[] = []) =>
  sources.length ? nameStem(filename(sources[0]!)) : remote.length ? nameStem(remote[0]!.name) : "";

export function NewProjectModal({ initialFiles, initialError, empty, notice, local, onClose, homes = [] }: {
  homes?: DeviceIdentity[];
  initialFiles: ImportSource[]; initialError?: string; empty: boolean; notice: string; local?: boolean; onClose(): void;
}) {
  const [home,setHome]=useState(()=>{try {
    const saved=localStorage.getItem("scarlet.newProjectDevice");
    return homes.find(d=>d.id===saved)?.id??homes[0]?.id??"";
  } catch { return homes[0]?.id??""; }});
  const remoteDevice = home && homes[0]?.id !== home ? homes.find(d => d.id === home) : undefined;
  const remoteClient = useMemo(() => (remoteDevice ? clientForDevice(remoteDevice.id) : undefined), [remoteDevice?.id]);
  const createProject = useProjectStore((s) => s.createProject);
  const navigate = useNavigate();
  const initialName = initialFiles.length ? nameFrom(initialFiles) : "";
  const [name, setName] = useState(initialName);
  const [files, setFiles] = useState<ImportSource[]>(initialFiles);
  const [remoteFiles, setRemoteFiles] = useState<SelectedRemoteVideo[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(initialError ?? null);
  const fileInput = useRef<HTMLInputElement>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const remoteFilesRef = useRef(remoteFiles);
  remoteFilesRef.current = remoteFiles;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // The name the first video last gave, so another selection renames a project the editor hasn't named themselves.
  const given = useRef(initialName);

  const syncGivenName = (localSources: ImportSource[], remoteSources: readonly SelectedRemoteVideo[]) => {
    // Videos chosen in the dialog name the project as videos dropped on the library do. A name the editor typed stays.
    const was = given.current, next = nameFrom(localSources, remoteSources);
    given.current = next;
    setName(typed => !typed.trim() || typed === was ? next : typed);
  };

  const selectFootage = (sources: ImportSource[]) => {
    filesRef.current = sources;
    setFiles(sources);
    syncGivenName(sources, remoteFilesRef.current);
  };

  const selectRemoteFootage = (next: SelectedRemoteVideo[]) => {
    remoteFilesRef.current = next;
    setRemoteFiles(next);
    syncGivenName(filesRef.current, next);
  };

  const toggleRemoteFootage = (video: RemoteVideoItem) => {
    if (busyRef.current || video.alreadyInProject) return;
    const current = remoteFilesRef.current;
    selectRemoteFootage(
      current.some(item => item.id === video.id)
        ? current.filter(item => item.id !== video.id)
        : [...current, { id: video.id, source: video.source, importId: crypto.randomUUID(), name: video.name }],
    );
  };

  const chooseHome = (id: string) => {
    setHome(id);
    if (remoteFilesRef.current.length) selectRemoteFootage([]);
    try { localStorage.setItem("scarlet.newProjectDevice", id); } catch {}
  };

  /** Videos chosen or dropped on the open dialog join the ones already there, once each. */
  const addFootage = (sources: ImportSource[]) => {
    if (busyRef.current || !sources.length) return;
    const current = filesRef.current;
    const has = new Set(current.map(sourceKey));
    selectFootage([...current, ...sources.filter(source => !has.has(sourceKey(source)))]);
  };

  const addDroppedPaths = async (paths: string[]) => {
    if (busyRef.current || !paths.length) return;
    setErr(null);
    try {
      const { files: resolved, emptyFolders } = await expandDroppedPaths(paths);
      if (busyRef.current) return;
      if (resolved.length) addFootage(resolved);
      const emptyMsg = emptyFolderMessage(emptyFolders);
      if (emptyMsg) setErr(emptyMsg);
    } catch (e) {
      if (!busyRef.current) setErr(errorMessage(e));
    }
  };

  const removeFootage = (index: number) => {
    if (!busy) selectFootage(files.filter((_, at) => at !== index));
  };

  const pick = async () => {
    if (!IS_DESKTOP) {
      fileInput.current?.click();
      return;
    }
    setErr(null);
    try {
      addFootage(await desktop.pickFiles());
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  const made = useRef<{ home: string; project: Project } | undefined>(undefined);
  const deferredRemoteFormat = useRef(false);
  const create = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      if (remoteDevice && remoteClient) {
        // Files that couldn't be read leave the dialog open. Trying again adds to the project already made.
        if (made.current?.home !== remoteDevice.id) {
          const { project } = await remoteClient.createProject({ name: name.trim() || "Untitled project", ...newProjectDefaults() });
          made.current = { home: remoteDevice.id, project };
          deferredRemoteFormat.current = false;
        }
        const { project } = made.current;
        if (remoteFiles.length) {
          const deferFormat = remoteFiles.length > 1;
          if (deferFormat) deferredRemoteFormat.current = true;
          const imported = await importRemoteVideos(remoteClient, project.id, remoteFiles, remoteDevice.name, { deferFormat });
          if (deferredRemoteFormat.current) {
            const best = bestVideoFormat(imported);
            if (best) {
              await remoteClient.updateProject(project.id, {
                settings: best,
                expectedFormat: { settings: project.settings, head: project.head },
              });
            }
          }
        }
        // Local files are sent in the background. Media shows how far they are, as it does for a project here.
        if (files.length) await addDeviceFiles(remoteDevice.id, project.id, files);
        window.location.assign(projectAddress(project.id, remoteDevice.id, files.length > 0 || remoteFiles.length > 0));
        return;
      }
      const project = await createProject({ name: name.trim() || "Untitled project" });
      if (empty) useUiStore.getState().offerFirstEditHint(project.id);
      if (files.length) void enqueueImports(project.id, files, matchFirstClip(project));
      // Open Media only when files are actually being imported; a blank project goes straight to the workspace.
      navigate(files.length ? `/p/${project.id}?panel=media` : `/p/${project.id}`);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      width={remoteDevice ? 500 : 440}
      onClose={() => { if (!busy) onClose(); }}
      title="New project"
      footer={
        <>
          <button className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" form="new-project" className="btn-primary" disabled={busy}>
            {busy && <Spinner className="size-3" />} Create project
          </button>
        </>
      }
    >
      <form id="new-project" onSubmit={e => { e.preventDefault(); void create(); }}>
        <Dropzone onFiles={sources => addFootage(Array.from(sources))} onPaths={paths => { void addDroppedPaths(paths); }} label="Drop to add files" notice={notice}>
          <Field label="Project name" htmlFor="np-name">
            <input id="np-name" className="field" value={name} disabled={busy} onChange={e => setName(e.target.value)} placeholder="Untitled project" />
          </Field>
          {homes.length>1 && <Field label="Work from" htmlFor="np-home"><PreferenceSelect id="np-home" value={home} disabled={busy}
            options={homes.map((d,i) => computerChoice(d.id, d, i ? { connected: true } : { label: "This device" }))} onChange={chooseHome} /></Field>}
          <fieldset>
            <legend className="label">Files</legend>
            <input ref={fileInput} type="file" hidden multiple accept={ACCEPTED_MEDIA} onChange={e => {
              if (e.target.files) addFootage(Array.from(e.target.files));
              e.target.value = "";
            }} />
            <button type="button" className="btn-ghost" aria-describedby="np-file-types" disabled={busy} onClick={() => void pick()}>
              {remoteDevice
                ? (files.length ? "Add from this computer…" : "Choose from this computer…")
                : (files.length ? "Add files…" : "Choose files…")}
            </button>
            {/* Each file has its own ×: Clear is for a longer list. */}
            {files.length > 1 && <button type="button" className="btn-quiet" disabled={busy} onClick={() => selectFootage([])}>Clear</button>}
            <p id="np-file-types" className="sr-only">{MEDIA_FORMAT_HINT}</p>
          </fieldset>
          {files.length > 0 && (
            <ul aria-label="Selected files" className="new-project-files">
              {files.map((file, index) => <li key={sourceKey(file)}>
                <span>{filename(file)}</span>
                <button type="button" className="new-project-file-remove" aria-label={`Remove ${filename(file)}`} title="Remove" disabled={busy}
                  onClick={() => removeFootage(index)}><Icon name="x" size={11} /></button>
              </li>)}
            </ul>
          )}
          {remoteDevice && remoteClient && (
            <RemoteLibraryVideos
              device={remoteDevice}
              client={remoteClient}
              selected={remoteFiles}
              onToggle={toggleRemoteFootage}
              onClear={() => selectRemoteFootage([])}
              disabled={busy}
              variant="inline"
            />
          )}
          {/* Said only when audio leaves this computer or can't be transcribed: local transcription is the quiet default. */}
          {(files.length > 0 || remoteFiles.length > 0) && notice && !local && <p className="mt-2 text-[12px] text-muted">{notice}</p>}
          <InlineError>{err}</InlineError>
        </Dropzone>
      </form>
    </Modal>
  );
}
