import type { DeviceIdentity } from "@scarlet/shared";
import type { Project } from "@scarlet/timeline";
import { projectAddress } from "../../lib/deviceScope";
import { addDeviceFiles } from "./deviceProjects";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { computerChoice } from "../../components/ui/ComputerIcon";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { activeDevice, clientForDevice, errorMessage, IS_DESKTOP } from "../../lib/client";
import { cachedComputer } from "../../lib/linkedDevices";
import { desktop } from "../../lib/desktop";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";
import { bestVideoFormat, matchFirstClip } from "../../lib/firstClipFormat";
import { ACCEPTED_MEDIA, MEDIA_FORMAT_HINT } from "../../lib/upload";
import { newProjectDefaults, useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { Dropzone, enqueueImports, filename, type ImportSource } from "../../components/media/UploadDropzone";
import { importRemoteVideos } from "../../components/media/RemoteLibraryVideos";
import { LinkedVideos, receiveLinkedVideos, unavailableVideoSource, type LinkedVideo } from "../../components/media/LinkedVideos";
import { Field, Icon, InlineError, Modal, Spinner } from "../../components/ui/primitives";

/** One file chosen twice is listed once: a path is itself, a browser file its name, size and date. */
const sourceKey = (source: ImportSource) => typeof source === "string" ? source : `${source.name}:${source.size}:${source.lastModified}`;
/** A project is named for its first video until the editor names it. */
const nameStem = (fileName: string) => fileName.replace(/\.[^.]+$/, "") || "Untitled project";
const nameFrom = (sources: ImportSource[], remote: readonly LinkedVideo[] = []) =>
  sources.length ? nameStem(filename(sources[0]!)) : remote.length ? nameStem(remote[0]!.name) : "";

export function NewProjectModal({ initialFiles, initialError, empty, notice, local, onClose, homes = [], here, connecting = false }: {
  homes?: DeviceIdentity[];
  here?: DeviceIdentity;
  connecting?: boolean;
  initialFiles: ImportSource[]; initialError?: string; empty: boolean; notice: string; local?: boolean; onClose(): void;
}) {
  const peers = homes.slice(1);
  const localDevice = homes[0] ?? here;
  const [remoteHome, setRemoteHome] = useState(() => {
    try {
      const saved = localStorage.getItem("scarlet.newProjectDevice");
      return peers.find(d => d.id === saved);
    } catch { return undefined; }
  });
  const settledSavedHome = useRef(peers.length > 0);
  const [browse, setBrowse] = useState(false);
  const [localProject, setLocalProject] = useState<Project>();
  const queued = useRef(false);
  const remoteDevice = peers.find(d => d.id === remoteHome?.id);
  const remoteClient = useMemo(() => remoteDevice && clientForDevice(remoteDevice.id), [remoteDevice?.id]);
  const createProject = useProjectStore((s) => s.createProject);
  const navigate = useNavigate();
  const initialName = initialFiles.length ? nameFrom(initialFiles) : "";
  const [name, setName] = useState(initialName);
  const [files, setFiles] = useState<ImportSource[]>(initialFiles);
  const [remoteFiles, setRemoteFiles] = useState<LinkedVideo[]>([]);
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

  const syncGivenName = (localSources: ImportSource[], remoteSources: readonly LinkedVideo[]) => {
    // Videos chosen in the dialog name the project as videos dropped on the library do. A name the editor typed stays.
    const was = given.current, next = nameFrom(localSources, remoteSources);
    given.current = next;
    if (!localProject) setName(typed => !typed.trim() || typed === was ? next : typed);
  };

  const selectFootage = (sources: ImportSource[]) => {
    filesRef.current = sources;
    setFiles(sources);
    syncGivenName(sources, remoteFilesRef.current);
  };

  const selectRemoteFootage = (next: LinkedVideo[]) => {
    remoteFilesRef.current = next;
    setRemoteFiles(next);
    syncGivenName(filesRef.current, next);
  };

  // When linked computers finish connecting after the dialog is already open, restore the last-used computer once.
  useEffect(() => {
    if (settledSavedHome.current || !peers.length) return;
    settledSavedHome.current = true;
    if (busyRef.current || localProject || browse || remoteFilesRef.current.length) return;
    try {
      const saved = localStorage.getItem("scarlet.newProjectDevice");
      const match = peers.find(d => d.id === saved);
      if (match) setRemoteHome(match);
    } catch { /* Storage is optional. */ }
  }, [peers, localProject, browse]);

  const unavailable = remoteHome && !remoteDevice
    ? `${remoteHome.name} is offline. Reconnect it or work from this device.`
    : unavailableVideoSource(peers, remoteFiles);

  const chooseHome = (id: string) => {
    settledSavedHome.current = true;
    setRemoteHome(peers.find(d => d.id === id));
    setBrowse(false);
    setErr(null);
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
    if (busy || unavailable) return;
    settledSavedHome.current = true;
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
      const project = localProject ?? await createProject({ name: name.trim() || "Untitled project" });
      if (remoteFiles.length) {
        // A retry after one computer accepted its batch must not create another project or send that batch again.
        setLocalProject(project);
        await receiveLinkedVideos(project.id, remoteFiles, id => {
          queued.current = true;
          setRemoteFiles(prev => prev.filter(video => video.device.id !== id));
        });
      }
      if (empty) useUiStore.getState().offerFirstEditHint(project.id);
      if (files.length) void enqueueImports(project.id, files, matchFirstClip(project));
      // Open Media only when files are actually being imported; a blank project goes straight to the workspace.
      navigate(projectAddress(project.id, activeDevice, files.length > 0 || queued.current));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      width={remoteHome || browse ? 500 : 440}
      onClose={() => { if (!busy) onClose(); }}
      title={activeDevice ? `New project on ${cachedComputer(activeDevice).name}` : "New project"}
      footer={
        <>
          <button className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" form="new-project" className="btn-primary" disabled={busy || !!unavailable}>
            {busy && <Spinner className="size-3" />} {localProject ? "Continue" : "Create project"}
          </button>
        </>
      }
    >
      <form id="new-project" onSubmit={e => { e.preventDefault(); void create(); }}>
        <Dropzone onFiles={sources => addFootage(Array.from(sources))} onPaths={paths => { void addDroppedPaths(paths); }} label="Drop to add files" notice={notice}>
          <Field label="Project name" htmlFor="np-name">
            <input id="np-name" className="field" value={name} disabled={busy || !!localProject} onChange={e => setName(e.target.value)} placeholder="Untitled project" />
          </Field>
          {(peers.length > 0 || remoteHome || connecting) && <Field label="Work from" htmlFor="np-home"
            hint={connecting && !peers.length && !remoteHome ? "Connecting to your other computers…" : undefined}>
            <PreferenceSelect id="np-home" value={remoteHome?.id ?? localDevice?.id ?? ""} disabled={busy || !!localProject || (!peers.length && !remoteHome)}
              valueLabel={remoteHome && !remoteDevice ? remoteHome.name : undefined}
              options={[computerChoice(localDevice?.id ?? "", localDevice ?? { name: "This device" }, { label: "This device" }),
                ...peers.map(d => computerChoice(d.id, d, { connected: true }))]} onChange={chooseHome} />
          </Field>}
          <fieldset>
            <legend className="label">Files</legend>
            <input ref={fileInput} type="file" hidden multiple accept={ACCEPTED_MEDIA} onChange={e => {
              if (e.target.files) addFootage(Array.from(e.target.files));
              e.target.value = "";
            }} />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn-ghost" aria-describedby="np-file-types" disabled={busy} onClick={() => void pick()}>
                {remoteHome
                  ? (files.length ? "Add from this computer…" : "Choose from this computer…")
                  : (files.length ? "Add files…" : "Choose files…")}
              </button>
              {!remoteHome && peers.length > 0 && (
                <button type="button" className="btn-ghost" disabled={busy} aria-expanded={browse}
                  onClick={() => setBrowse(open => !open)}>
                  From another computer <span className={browse ? "-rotate-90" : "rotate-90"}><Icon name="chevron" size={11} /></span>
                </button>
              )}
              {files.length > 1 && <button type="button" className="btn-quiet" disabled={busy} onClick={() => selectFootage([])}>Clear</button>}
            </div>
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
          <LinkedVideos devices={remoteHome ? (remoteDevice ? [remoteDevice] : []) : peers}
            copyToThisDevice={!remoteHome} expanded={!!remoteHome || browse} selected={remoteFiles} onChange={selectRemoteFootage} disabled={busy} />
          {!remoteHome && remoteFiles.length > 0 && <p className="mt-2 text-[12px] text-muted">
            Selected videos will be copied to this device.
          </p>}
          {/* Said only when audio leaves this computer or can't be transcribed: local transcription is the quiet default. */}
          {(files.length > 0 || remoteFiles.length > 0) && notice && !local && <p className="mt-2 text-[12px] text-muted">{notice}</p>}
          <InlineError>{unavailable || (err && localProject ? `Your project was created. ${err}` : err)}</InlineError>
        </Dropzone>
      </form>
    </Modal>
  );
}
