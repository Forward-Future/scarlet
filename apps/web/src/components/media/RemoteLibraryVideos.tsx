import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DeviceIdentity, FolderVideoItem, LibraryMediaProject } from "@scarlet/shared";
import type { MediaAsset, Project } from "@scarlet/timeline";
import type { ScarletApi } from "../../lib/api";
import { errorMessage } from "../../lib/client";
import { matchAddedClip } from "../../lib/firstClipFormat";
import { clock, fmtBytes, plural } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Icon, InlineError, Modal, Spinner } from "../ui/primitives";

export interface RemoteVideoItem {
  id: string;
  /** Where this video comes from on the linked computer: a shared folder (default Scarlet folder or enabled extra folder) or an existing project. */
  source: "project" | "folder";
  name: string;
  /** Folder name (for folder videos) or project name (for project videos). */
  projectName: string;
  /** Other projects on that computer that also hold the same video (by fingerprint). */
  otherProjects: number;
  isDefaultFolder?: boolean;
  duration?: number;
  size?: number;
  /** True when the open destination project already has a copy of this video. */
  alreadyInProject?: boolean;
}

export interface SelectedRemoteVideo {
  id: string;
  source?: "project" | "folder";
  /** Stable idempotency key so retrying after an error never duplicates an already-imported video. */
  importId: string;
  name: string;
}

const nameSizeKey = (name: string, size?: number) => size !== undefined ? `ns:${name.toLowerCase()}:${size}` : undefined;

/**
 * Collect available videos from another computer's shared folders (Scarlet's default video folder + enabled folders)
 * and Scarlet projects, deduplicated cleanly by content fingerprint or matching name + size.
 */
export function collectRemoteVideos(
  projects: readonly LibraryMediaProject[],
  opts: {
    folderVideos?: readonly FolderVideoItem[];
    excludeProjectId?: string;
    existingHashes?: ReadonlySet<string>;
  } = {},
): RemoteVideoItem[] {
  type Entry = RemoteVideoItem & { seenProjects: Set<string> };
  const entries: Entry[] = [];
  const byKey = new Map<string, Entry>();
  const byNameSize = new Map<string, Entry>();

  // Folder videos first (Scarlet's default transferred-videos folder and any extra folders enabled in Settings).
  for (const fv of opts.folderVideos ?? []) {
    const key = fv.hash ? `hash:${fv.hash}` : `folder:${fv.id}`;
    if (byKey.has(key)) continue;
    const entry: Entry = {
      id: fv.id,
      source: "folder",
      name: fv.name,
      projectName: fv.folderName,
      otherProjects: 0,
      isDefaultFolder: fv.isDefaultFolder,
      duration: fv.duration,
      size: fv.size,
      alreadyInProject: Boolean(fv.hash && opts.existingHashes?.has(fv.hash)),
      seenProjects: new Set(),
    };
    byKey.set(key, entry);
    const ns = nameSizeKey(fv.name, fv.size);
    if (ns && !byNameSize.has(ns)) byNameSize.set(ns, entry);
    entries.push(entry);
  }

  for (const project of projects) {
    if (opts.excludeProjectId && project.id === opts.excludeProjectId) continue;
    for (const file of project.files) {
      if (file.kind !== "video" || file.missing || file.failed) continue;
      const key = file.hash ? `hash:${file.hash}` : `id:${file.id}`;
      const ns = nameSizeKey(file.name, file.size);
      const existing = byKey.get(key) ?? (ns ? byNameSize.get(ns) : undefined);
      if (existing) {
        if (existing.duration === undefined && file.duration !== undefined) existing.duration = file.duration;
        if (!existing.alreadyInProject && file.hash && opts.existingHashes?.has(file.hash)) {
          existing.alreadyInProject = true;
        }
        if (existing.source === "project" && !existing.seenProjects.has(project.id)) {
          existing.seenProjects.add(project.id);
          existing.otherProjects += 1;
        }
        continue;
      }
      const entry: Entry = {
        id: file.id,
        source: "project",
        name: file.name,
        projectName: project.name,
        otherProjects: 0,
        duration: file.duration,
        size: file.size,
        alreadyInProject: Boolean(file.hash && opts.existingHashes?.has(file.hash)),
        seenProjects: new Set([project.id]),
      };
      byKey.set(key, entry);
      if (ns && !byNameSize.has(ns)) byNameSize.set(ns, entry);
      entries.push(entry);
    }
  }
  const available: RemoteVideoItem[] = [];
  const already: RemoteVideoItem[] = [];
  for (const { seenProjects: _s, ...item } of entries) {
    (item.alreadyInProject ? already : available).push(item);
  }
  return [...available, ...already];
}

export function remoteLibraryError(error: unknown, deviceName: string): string {
  const message = errorMessage(error);
  if (/not found/i.test(message)) {
    return `Update Scarlet on ${deviceName} to see its videos here.`;
  }
  return message;
}

export function remoteImportError(error: unknown, deviceName: string): string {
  const message = errorMessage(error);
  if (/provide [`'"]?path[`'"]?,\s*[`'"]?url[`'"]?,(?:\s*[`'"]?attachmentId[`'"]?,)?\s*or\s*[`'"]?(?:attachmentId|mediaId)[`'"]?/i.test(message)) {
    return `Update Scarlet on ${deviceName} to add videos from its library.`;
  }
  return message;
}

export async function importRemoteVideos(
  client: ScarletApi,
  projectId: string,
  videos: readonly SelectedRemoteVideo[],
  deviceName: string,
  opts?: { deferFormat?: boolean; onImported?: (media: MediaAsset, video: SelectedRemoteVideo) => void },
): Promise<MediaAsset[]> {
  const imported: MediaAsset[] = [];
  for (const video of videos) {
    try {
      const target = video.source === "folder" ? { folderVideoId: video.id } : { mediaId: video.id };
      const { media } = await client.importMedia(projectId, {
        ...target,
        importId: video.importId,
        ...(opts?.deferFormat && { deferFormat: true }),
      });
      imported.push(media);
      opts?.onImported?.(media, video);
    } catch (error) {
      throw new Error(remoteImportError(error, deviceName));
    }
  }
  return imported;
}

function RemoteVideoThumb({ client, video }: { client: ScarletApi; video: RemoteVideoItem }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [video.id]);
  const src = video.source === "folder"
    ? (typeof client.folderVideoFrameUrl === "function" ? client.folderVideoFrameUrl(video.id, 160) : "")
    : client.frameUrl(video.id, video.duration ? Math.min(1, video.duration / 2) : 0, 160);
  if (failed || !src) {
    return (
      <span className="remote-video-thumb is-fallback" aria-hidden="true">
        <Icon name="film" size={14} />
      </span>
    );
  }
  return (
    <span className="remote-video-thumb" aria-hidden="true">
      <img src={src} alt="" draggable={false} loading="lazy" onError={() => setFailed(true)} />
    </span>
  );
}

/**
 * Videos in a linked computer’s shared folders and projects, for New project and Media.
 */
export function RemoteLibraryVideos({
  device,
  client,
  selected,
  onToggle,
  onClear,
  disabled = false,
  excludeProjectId,
  existingHashes,
  copyToThisDevice = false,
  devicePicker,
  variant = "inline",
}: {
  device: Pick<DeviceIdentity, "id" | "name" | "kind">;
  client: ScarletApi;
  selected: readonly SelectedRemoteVideo[];
  onToggle: (video: RemoteVideoItem) => void;
  onClear?: () => void;
  disabled?: boolean;
  excludeProjectId?: string;
  existingHashes?: ReadonlySet<string>;
  copyToThisDevice?: boolean;
  devicePicker?: ReactNode;
  variant?: "inline" | "modal";
}) {
  const [data, setData] = useState<{ projects: LibraryMediaProject[]; folderVideos: FolderVideoItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const loading = data === null && error === null;

  useEffect(() => {
    setQuery("");
  }, [device.id]);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    client.libraryMedia()
      .then(res => {
        if (!live) return;
        if (copyToThisDevice && !res.canSendVideos) {
          setError(`Update Scarlet on ${device.name} to copy videos from it.`);
          return;
        }
        setData({ projects: res.projects, folderVideos: res.folderVideos ?? [] });
      })
      .catch(err => { if (live) setError(remoteLibraryError(err, device.name)); });
    return () => { live = false; };
  }, [client, device.id, device.name, reload, copyToThisDevice]);

  const videos = useMemo(
    () => (data ? collectRemoteVideos(data.projects, { folderVideos: data.folderVideos, excludeProjectId, existingHashes }) : []),
    [data, excludeProjectId, existingHashes],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return videos;
    return videos.filter(v => v.name.toLowerCase().includes(q) || v.projectName.toLowerCase().includes(q));
  }, [videos, query]);

  const selectedIds = useMemo(() => new Set(selected.map(s => s.id)), [selected]);
  const selectableCount = useMemo(() => videos.filter(v => !v.alreadyInProject).length, [videos]);

  return (
    <div className={`remote-library-picker is-${variant}`}>
      <div className="remote-library-head">
        <div className="remote-library-title">
          {devicePicker ?? (variant === "inline" ? (
            <>
              <ComputerIcon device={device} size={13} />
              <span>Videos on {device.name}</span>
            </>
          ) : (
            <span>{loading ? `Looking on ${device.name}…` : plural(selectableCount, "video") + " available"}</span>
          ))}
        </div>
        <div className="remote-library-actions">
          {selected.length > 0 && (
            <>
              <span className="remote-library-count">{selected.length} selected</span>
              {onClear && (
                <button type="button" className="btn-quiet remote-library-clear" disabled={disabled} onClick={onClear}>
                  Clear
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="btn-icon remote-library-refresh"
            aria-label={`Refresh videos on ${device.name}`}
            title="Refresh"
            disabled={disabled || loading}
            onClick={() => setReload(n => n + 1)}
          >
            <Icon name="refresh" size={12} />
          </button>
        </div>
      </div>

      {videos.length > 5 && (
        <div className="remote-library-search">
          <Icon name="search" size={12} />
          <input
            type="search"
            value={query}
            disabled={disabled}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
            placeholder="Filter videos…"
            aria-label={`Filter videos on ${device.name}`}
          />
          {query && (
            <button type="button" className="btn-icon" aria-label="Clear filter" title="Clear filter" onClick={() => setQuery("")}>
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
      )}

      {loading ? (
        <div className="remote-library-state" role="status">
          <Spinner className="size-3.5" />
          <span>Looking for videos on {device.name}…</span>
        </div>
      ) : error ? (
        <div className="remote-library-state is-error">
          <InlineError>{error}</InlineError>
          <button type="button" className="btn-quiet remote-library-retry" disabled={disabled} onClick={() => setReload(n => n + 1)}>
            Try again
          </button>
        </div>
      ) : videos.length === 0 ? (
        <p className="remote-library-state">
          {excludeProjectId
            ? `No videos from other projects or folders on ${device.name} yet.`
            : `No videos in Scarlet on ${device.name} yet. Include more folders in Settings › Media on ${device.name}.`}
        </p>
      ) : filtered.length === 0 ? (
        <p className="remote-library-state">No matching videos.</p>
      ) : (
        <ul className="remote-video-list" aria-label={`Videos on ${device.name}`}>
          {filtered.map(video => {
            const checked = selectedIds.has(video.id);
            const meta = [video.duration !== undefined ? clock(video.duration) : "", video.size !== undefined ? fmtBytes(video.size) : ""]
              .filter(Boolean)
              .join(" · ");
            const source = video.source === "folder"
              ? video.projectName
              : (video.otherProjects > 0 ? `${video.projectName} · +${video.otherProjects} more` : video.projectName);
            return (
              <li key={video.id} className={`remote-video-row${checked ? " is-selected" : ""}${video.alreadyInProject ? " is-existing" : ""}`}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || video.alreadyInProject}
                    onChange={() => onToggle(video)}
                  />
                  <RemoteVideoThumb client={client} video={video} />
                  <span className="remote-video-info">
                    <span className="remote-video-name" title={video.name}>{video.name}</span>
                    <span className={`remote-video-sub${video.source === "folder" ? " is-folder" : ""}`} title={source}>
                      {video.source === "folder" && <Icon name="folder" size={11} />}
                      <span>{source}</span>
                    </span>
                  </span>
                  {video.alreadyInProject ? (
                    <span className="remote-video-tag">Already in project</span>
                  ) : meta ? (
                    <span className="remote-video-meta">{meta}</span>
                  ) : null}
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Modal opened from Media inside a remote project to add videos already on that computer. */
export function RemoteLibraryModal({
  device,
  client,
  project,
  existingMedia,
  onClose,
}: {
  device: Pick<DeviceIdentity, "id" | "name" | "kind">;
  client: ScarletApi;
  project: Pick<Project, "id" | "settings" | "head">;
  existingMedia: readonly MediaAsset[];
  onClose(): void;
}) {
  const [selected, setSelected] = useState<SelectedRemoteVideo[]>([]);
  const [importing, setImporting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Keep any selected videos' hashes from before this modal opened so already-added videos don't jump mid-import.
  const initialHashes = useRef<ReadonlySet<string> | null>(null);
  if (!initialHashes.current) {
    initialHashes.current = new Set(existingMedia.map(m => m.hash).filter((h): h is string => Boolean(h)));
  }

  const toggle = (video: RemoteVideoItem) => {
    if (importing || video.alreadyInProject) return;
    setSelected(prev => prev.some(s => s.id === video.id)
      ? prev.filter(s => s.id !== video.id)
      : [...prev, { id: video.id, source: video.source, importId: crypto.randomUUID(), name: video.name }]);
  };

  const add = async () => {
    if (importing || !selected.length) return;
    setImporting(true);
    setErr(null);
    const matchFormat = matchAddedClip(project, existingMedia.some(m => m.kind === "video"));
    let importedAny = false;
    try {
      await importRemoteVideos(client, project.id, selected, device.name, {
        deferFormat: Boolean(matchFormat),
        onImported: (media, video) => {
          importedAny = true;
          useProjectStore.getState().upsertMedia(project.id, media);
          matchFormat?.add(media);
          setSelected(prev => prev.filter(s => s.id !== video.id));
        },
      });
      if (matchFormat) await matchFormat.settle();
      onClose();
    } catch (error) {
      if (importedAny && matchFormat) {
        await matchFormat.settle().catch(() => {});
      }
      setErr(errorMessage(error));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open
      width={520}
      title={`Videos on ${device.name}`}
      onClose={() => { if (!importing) onClose(); }}
      footer={
        <>
          <button type="button" className="btn-ghost" disabled={importing} onClick={onClose}>Cancel</button>
          <button type="button" className="btn-primary" disabled={importing || !selected.length} onClick={() => void add()}>
            {importing && <Spinner className="size-3" />}
            {selected.length ? `Add ${plural(selected.length, "video")}` : "Add videos"}
          </button>
        </>
      }
    >
      <RemoteLibraryVideos
        device={device}
        client={client}
        selected={selected}
        onToggle={toggle}
        onClear={() => setSelected([])}
        disabled={importing}
        excludeProjectId={project.id}
        existingHashes={initialHashes.current}
        variant="modal"
      />
      <InlineError>{err}</InlineError>
    </Modal>
  );
}
