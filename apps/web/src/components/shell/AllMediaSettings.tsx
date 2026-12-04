import { useEffect, useMemo, useState } from "react";
import type { DeviceIdentity, LibraryMediaFile, LibraryMediaProject, LinkedComputer, ProjectSummary } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop, isDesktop } from "../../lib/desktop";
import { clock, fmtBytes, plural } from "../../lib/format";
import { deviceCall, devicesAvailable, useDeviceList } from "../../lib/linkedDevices";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Icon, InlineError } from "../ui/primitives";
import { ReconnectButton } from "./ReconnectButton";

/** What showing a file in its folder is called where Scarlet runs. */
const revealLabel = /Mac/.test(navigator.userAgent) ? "Show in Finder" : /Windows/.test(navigator.userAgent) ? "Show in Explorer" : "Show in folder";

type Read = { projects: LibraryMediaProject[] } | { error: string } | undefined;

interface ComputerGroup {
  device: DeviceIdentity;
  here: boolean;
  status: "online" | "reconnecting" | "offline";
  read: Read;
  /** What an offline computer had when it last answered, from the Projects list. */
  remembered?: ProjectSummary[];
}

const totalBytes = (files: LibraryMediaFile[]) => files.reduce((sum, f) => sum + (f.size ?? 0), 0);

function filesLine(files: LibraryMediaFile[]) {
  if (!files.length) return "No files";
  const bytes = totalBytes(files);
  return plural(files.length, "file") + (bytes ? ` · ${fmtBytes(bytes)}` : "");
}

function peerStatus(peer: LinkedComputer) {
  return peer.status ?? (peer.online ? "online" : "offline");
}

function FileRow({ file, here }: { file: LibraryMediaFile; here: boolean }) {
  const [error, setError] = useState("");
  const meta = [file.duration !== undefined ? clock(file.duration) : "", file.size !== undefined ? fmtBytes(file.size) : ""].filter(Boolean).join(" · ");
  return <li className="all-media-file">
    <span className="all-media-kind" aria-hidden><Icon name={file.kind === "audio" ? "audio" : file.kind === "video" ? "film" : "image"} size={14} /></span>
    <span className="all-media-name" title={file.name}>{file.name}</span>
    {file.missing && <span className="all-media-missing">Missing</span>}
    <span className="all-media-meta">{meta}</span>
    {here && isDesktop() && file.file && !file.missing && (
      <button type="button" className="btn-quiet all-media-reveal" title={revealLabel}
        onClick={() => { setError(""); void desktop.revealPath(file.file!).catch(e => setError(errorMessage(e))); }}>
        {revealLabel}
      </button>
    )}
    {error && <span className="all-media-error" role="alert">{error}</span>}
  </li>;
}

function ProjectRow({ project, here }: { project: LibraryMediaProject; here: boolean }) {
  if (!project.files.length) {
    return <div className="all-media-project is-empty">
      <div className="all-media-summary"><span className="all-media-chevron" aria-hidden /><strong>{project.name}</strong><small>No files</small></div>
    </div>;
  }
  return <details className="all-media-project">
    <summary className="all-media-summary">
      <span className="all-media-chevron" aria-hidden><Icon name="chevron" size={12} /></span>
      <strong title={project.name}>{project.name}</strong>
      <small>{filesLine(project.files)}</small>
    </summary>
    <ul className="all-media-files">
      {project.files.map(f => <FileRow key={f.id} file={f} here={here} />)}
    </ul>
  </details>;
}

function GroupBody({ group, onReconnected }: { group: ComputerGroup; onReconnected: () => void }) {
  if (group.status !== "online" && !group.here) {
    return <>
      <p className="all-media-note">
        {group.status === "reconnecting" ? "Reconnecting…" : "Offline. Its files show here once it’s back."}
        {group.status === "offline" && <ReconnectButton device={group.device.id} name={group.device.name} onReconnected={onReconnected} />}
      </p>
      {group.remembered?.map(p => (
        <div key={p.id} className="all-media-project is-empty is-offline">
          <div className="all-media-summary"><span className="all-media-chevron" aria-hidden /><strong>{p.name}</strong>
            <small>{p.mediaCount ? plural(p.mediaCount, "file") : "No files"}</small></div>
        </div>
      ))}
    </>;
  }
  if (!group.read) return <p className="all-media-note">Looking…</p>;
  if ("error" in group.read) return <div className="all-media-note"><InlineError>{group.read.error}</InlineError></div>;
  if (!group.read.projects.length) return <p className="all-media-note">No projects yet.</p>;
  return <>{group.read.projects.map(p => <ProjectRow key={p.id} project={p} here={group.here} />)}</>;
}

/**
 * Settings › Media › All media: every file the editor added, project by project, on this computer and each of their
 * other computers, so they can find their footage without opening each project. A file here shows in its folder on
 * this computer; another computer's files are listed with their size and length, as paths stay where they are.
 */
export function AllMediaSettings() {
  const { view, peers: catalog, refresh } = useDeviceList(true);
  const [here, setHere] = useState<Read>();
  const [away, setAway] = useState<Record<string, Read>>({});
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    computerApi().libraryMedia()
      .then(r => { if (live) setHere({ projects: r.projects }); })
      .catch(e => { if (live) setHere({ error: errorMessage(e) }); });
    return () => { live = false; };
  }, [revision]);

  // The engine keeps known computers listed while this computer reconnects or needs a fresh sign-in.
  const linked = devicesAvailable && view && view.state !== "off" && view.state !== "unavailable" ? view.peers : [];
  const onlineKey = linked.filter(p => peerStatus(p) === "online").map(p => p.id).sort().join(",");
  useEffect(() => {
    if (!onlineKey) return;
    let live = true;
    for (const id of onlineKey.split(",")) {
      deviceCall<{ projects: LibraryMediaProject[] }>(`/to/${id}/api/storage/media`)
        .then(r => ({ projects: r.projects }), e => ({ error: /not found/i.test(errorMessage(e))
          ? "Update Scarlet on this computer to see its files here." : errorMessage(e) }))
        .then(read => { if (live) setAway(a => ({ ...a, [id]: read })); });
    }
    return () => { live = false; };
  }, [onlineKey, revision]);

  const groups = useMemo<ComputerGroup[]>(() => [
    { device: view?.device ?? { id: "here", name: "This computer" }, here: true, status: "online", read: here },
    ...linked.map(peer => ({
      device: peer, here: false, status: peerStatus(peer), read: away[peer.id],
      remembered: catalog.find(d => d.id === peer.id)?.projects,
    })),
  ], [view, linked, here, away, catalog]);

  const everyFile = groups.flatMap(g => g.read && "projects" in g.read ? g.read.projects.flatMap(p => p.files) : []);
  const several = groups.length > 1;

  return <section className="card transcription-preferences all-media" aria-labelledby="all-media-heading">
    <div className="transcription-header">
      <div className="transcription-heading">
        <span className="transcription-glyph"><Icon name="library" size={20} /></span>
        <div>
          <h2 id="all-media-heading">All media</h2>
          <p>{several ? "Every file you’ve added, project by project, on each of your computers." : "Every file you’ve added, project by project."}</p>
        </div>
      </div>
      <div className="all-media-total">
        {everyFile.length > 0 && <span>{filesLine(everyFile)}</span>}
        <button type="button" className="btn-quiet text-[12px] py-1 px-2" onClick={() => { setRevision(n => n + 1); refresh(); }}>Refresh</button>
      </div>
    </div>
    <div className="all-media-list">
      {groups.map(group => (
        <div key={group.device.id} className={`all-media-computer${group.status === "offline" && !group.here ? " is-offline" : ""}`}>
          {several && <div className="all-media-computer-head">
            <strong><ComputerIcon device={group.device} size={16} />{group.device.name}</strong>
            <small>{group.here ? "This computer" : group.status === "online" ? "Connected" : group.status === "reconnecting" ? "Reconnecting…" : "Offline"}</small>
          </div>}
          <GroupBody group={group} onReconnected={() => { setRevision(n => n + 1); refresh(); }} />
        </div>
      ))}
    </div>
  </section>;
}
