import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DeviceIdentity, FolderVideoItem, LibraryMediaProject, LibraryMediaResponse } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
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

// Only name a cause the other computer actually reported. Older versions use
// video_folder_unavailable for several different kinds of read failure.
function videoProblem(error: unknown) {
  if (!(error instanceof ScarletApiError)) return "unknown";
  switch (error.code) {
    case "video_folder_unavailable": {
      const details = error.details;
      return details && typeof details === "object" && "reason" in details && details.reason === "timeout"
        ? "timeout" : "unavailable";
    }
    case "video_folder_permission": return "permission";
    // An import can also return "project not found" if the destination was deleted.
    case "not_found": return /^video not found$/i.test(error.message) ? "missing" : "unknown";
    case "device_offline": return "offline";
    case "device_timeout": return "slow";
    default: return "unknown";
  }
}

export function remoteLibraryError(error: unknown, deviceName: string): string {
  switch (videoProblem(error)) {
    case "timeout": return `The video folder on ${deviceName} didn’t respond in time.`;
    case "permission": return `Scarlet needs permission to read the video folder on ${deviceName}. Check folder access there.`;
    case "offline": return `Scarlet can’t reach ${deviceName}. Check its connection.`;
    case "slow": return `${deviceName} didn’t respond in time. Check its connection.`;
  }
  const message = errorMessage(error);
  if (/not found/i.test(message)) {
    return `Update Scarlet on ${deviceName} to see its videos here.`;
  }
  return message;
}

/** The row already names the file and computer. Keep the full context for
 * assistive technology and for a selection hidden by a filter or refresh. */
export class RemoteVideoError extends Error {
  constructor(readonly video: SelectedRemoteVideo, device: string, readonly problem: ReturnType<typeof videoProblem>,
    readonly label: string, readonly hint = "") {
    super(`Couldn’t open “${video.name}” on ${device}. ${label}. ${hint || "Try again or deselect the video."}`);
  }
}

export function remoteImportError(error: unknown, deviceName: string, video: SelectedRemoteVideo): Error {
  const problem = videoProblem(error);
  const issue = (label: string, hint?: string) => new RemoteVideoError(video, deviceName, problem, label, hint);
  if (problem === "offline") return issue("Computer unreachable", `Check the connection to ${deviceName}.`);
  if (problem === "slow") return issue("Computer didn’t respond in time");
  if (video.source === "folder") {
    switch (problem) {
      case "timeout": return issue("Folder didn’t respond in time");
      case "permission": return issue("Folder access denied", `Allow folder access on ${deviceName}.`);
      case "missing": return issue("File changed or no longer shared", "Refresh the list or deselect the video.");
      case "unavailable": return issue("Can’t read the video folder");
    }
  }
  const message = errorMessage(error);
  if (/provide [`'"]?path[`'"]?,\s*[`'"]?url[`'"]?,(?:\s*[`'"]?attachmentId[`'"]?,)?\s*or\s*[`'"]?(?:attachmentId|mediaId)[`'"]?/i.test(message)) {
    return new Error(`Update Scarlet on ${deviceName} to add videos from its library.`);
  }
  return new Error(message);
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
      throw remoteImportError(error, deviceName, video);
    }
  }
  return imported;
}

type PreviewProblem = ReturnType<typeof videoProblem> | "readable";

function previewReason(problem: PreviewProblem, count = 1) {
  switch (problem) {
    case "timeout": return { label: "Folder timed out", detail: "The video folder didn’t respond in time." };
    case "permission": return { label: "Permission needed", detail: "Scarlet needs permission to read the video folder." };
    case "missing": return { label: "Check location or sharing", detail: count === 1
      ? "The video may have moved or may no longer be shared."
      : "The videos may have moved or may no longer be shared." };
    case "offline": return { label: "Computer unreachable", detail: "Scarlet can’t reach the other computer." };
    case "slow": return { label: "Computer timed out", detail: "The other computer didn’t respond in time." };
    case "unavailable": return { label: "Folder unreadable", detail: "Scarlet can’t read the video folder." };
    case "readable": return { label: "Video still opens", detail: count === 1
      ? "The video still opens. You can try adding it."
      : "The videos still open. You can try adding them." };
    case "unknown": return { label: "Preview unavailable", detail: "" };
  }
}

function RemoteVideoThumb({ client, video, canCheck, onFailure }: {
  client: ScarletApi;
  video: RemoteVideoItem;
  canCheck?: boolean;
  onFailure: (problem: PreviewProblem) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const checking = useRef<AbortController | null>(null);
  const src = video.source === "folder"
    ? client.folderVideoFrameUrl(video.id, 160)
    : client.frameUrl(video.id, video.duration ? Math.min(1, video.duration / 2) : 0, 160);
  useEffect(() => () => {
    checking.current?.abort();
    checking.current = null;
  }, [src]);

  // An image error has no response body. Ask whether the original opens
  // before suggesting a fix, without holding up other pictures or selection.
  const diagnose = async () => {
    if (!canCheck || video.source !== "folder") return onFailure("unknown");
    if (checking.current) return;
    const request = new AbortController();
    checking.current = request;
    const timer = setTimeout(() => {
      if (request.signal.aborted) return;
      request.abort();
      onFailure("unknown");
    }, 6_000);
    try {
      await client.checkFolderVideo(video.id, request.signal);
      if (!request.signal.aborted) onFailure("readable");
    } catch (error) {
      if (!request.signal.aborted) onFailure(videoProblem(error));
    } finally {
      clearTimeout(timer);
    }
  };
  return (
    <span className="remote-video-thumb" aria-hidden="true">
      {!loaded && <Spinner className="absolute size-3" />}
      <img src={src} alt="" draggable={false} loading="lazy" className={loaded ? undefined : "opacity-0"}
        onLoad={() => setLoaded(true)} onError={() => void diagnose()} />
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
  onRemove,
  onClear,
  disabled = false,
  excludeProjectId,
  existingHashes,
  copyToThisDevice = false,
  devicePicker,
  issue,
  variant = "inline",
}: {
  device: Pick<DeviceIdentity, "id" | "name" | "kind">;
  client: ScarletApi;
  selected: readonly SelectedRemoteVideo[];
  onToggle: (video: RemoteVideoItem, canCheckFolderVideos?: boolean) => void;
  onRemove: (importId: string) => void;
  onClear?: () => void;
  disabled?: boolean;
  excludeProjectId?: string;
  existingHashes?: ReadonlySet<string>;
  copyToThisDevice?: boolean;
  devicePicker?: ReactNode;
  issue?: RemoteVideoError;
  variant?: "inline" | "modal";
}) {
  const [data, setData] = useState<LibraryMediaResponse | null>(null);
  const [failedPreviews, setFailedPreviews] = useState<ReadonlyMap<string, PreviewProblem>>(new Map());
  const problems = new Set(failedPreviews.values());
  const commonProblem = problems.size === 1 ? problems.values().next().value : undefined;
  const explanation = commonProblem && commonProblem !== issue?.problem && previewReason(commonProblem, failedPreviews.size).detail;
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
    setFailedPreviews(new Map());
    setError(null);
    client.libraryMedia()
      .then(res => {
        if (!live) return;
        if (copyToThisDevice && !res.canSendVideos) {
          setError(`Update Scarlet on ${device.name} to copy videos from it.`);
          return;
        }
        setData(res);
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

  const issueRow = useRef<HTMLLIElement>(null);
  const showInRow = issue && filtered.some(video => video.id === issue.video.id);
  useEffect(() => {
    if (showInRow) issueRow.current?.scrollIntoView({ block: "nearest" });
  }, [issue, showInRow]);

  const selectedIds = useMemo(() => new Set(selected.map(s => s.id)), [selected]);
  const unlisted = useMemo(() => {
    if (!data || !selected.length) return [];
    const listed = new Set(videos.map(video => video.id));
    return selected.filter(video => !listed.has(video.id));
  }, [data, videos, selected]);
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

      {unlisted.length > 0 && <ul className="max-h-28 overflow-y-auto px-3 py-1 text-xs" aria-label="Selected videos no longer listed">
        {unlisted.map(video => <li key={video.importId} className="flex items-center gap-2 py-1">
          <span className="min-w-0 flex-1 truncate" title={video.name}>{video.name}</span>
          <span className="text-muted">No longer listed</span>
          <button type="button" className="btn-icon" title="Remove" aria-label={`Remove ${video.name} from selection`}
            disabled={disabled} onClick={() => onRemove(video.importId)}><Icon name="x" size={11} /></button>
        </li>)}
      </ul>}
      {(videos.length > 5 || query) && (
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
            const failure = issue?.video.id === video.id ? issue : undefined;
            const problem = failedPreviews.get(video.id);
            const reason = problem && previewReason(problem);
            const meta = [video.duration !== undefined ? clock(video.duration) : "", video.size !== undefined ? fmtBytes(video.size) : ""]
              .filter(Boolean)
              .join(" · ");
            const source = video.source === "folder"
              ? video.projectName
              : (video.otherProjects > 0 ? `${video.projectName} · +${video.otherProjects} more` : video.projectName);
            return (
              <li key={video.id} ref={failure ? issueRow : undefined} className={`remote-video-row${checked ? " is-selected" : ""}${video.alreadyInProject ? " is-existing" : ""}`}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || video.alreadyInProject}
                    onChange={() => onToggle(video, data?.canCheckFolderVideos)}
                  />
                  {reason
                    ? <span className="remote-video-thumb" title={reason.detail || reason.label}><Icon name="film" size={14} /></span>
                    : <RemoteVideoThumb key={reload} client={client} video={video} canCheck={data?.canCheckFolderVideos}
                        onFailure={why => setFailedPreviews(prev => new Map(prev).set(video.id, why))} />}
                  <span className="remote-video-info">
                    <span className="remote-video-name" title={video.name}>{video.name}</span>
                    {failure ? (
                      <span className="remote-video-issue" role="alert" aria-label={failure.message} title={failure.message}>
                        <Icon name="warning" size={12} />{failure.label}
                      </span>
                    ) : reason && !commonProblem ? (
                      <span className="remote-video-sub" title={reason.detail || source}>{reason.label}</span>
                    ) : <span className={`remote-video-sub${video.source === "folder" ? " is-folder" : ""}`} title={source}>
                      {video.source === "folder" && <Icon name="folder" size={11} />}
                      <span>{source}</span>
                    </span>}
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
      {issue && !showInRow && (
        <div className="remote-video-issue px-3 py-2" role="alert">
          <Icon name="warning" size={12} />
          <span>{issue.video.name} · {issue.label}</span>
        </div>
      )}
      {failedPreviews.size > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--color-seam)] px-3 py-1 text-xs text-muted">
          <span role="status">
            {plural(failedPreviews.size, "preview")} unavailable
            {explanation && <span className="block">{explanation}</span>}
          </span>
          <button type="button" className="btn-quiet remote-library-retry shrink-0 whitespace-nowrap" disabled={disabled} onClick={() => setFailedPreviews(new Map())}>
            Retry previews
          </button>
        </div>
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
  const [err, setErr] = useState<string | RemoteVideoError | null>(null);
  // Keep any selected videos' hashes from before this modal opened so already-added videos don't jump mid-import.
  const initialHashes = useRef<ReadonlySet<string> | null>(null);
  if (!initialHashes.current) {
    initialHashes.current = new Set(existingMedia.map(m => m.hash).filter((h): h is string => Boolean(h)));
  }

  const toggle = (video: RemoteVideoItem) => {
    if (importing || video.alreadyInProject) return;
    setErr(null);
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
      setErr(error instanceof RemoteVideoError ? error : errorMessage(error));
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
        onRemove={importId => { setErr(null); setSelected(prev => prev.filter(video => video.importId !== importId)); }}
        onClear={() => { setErr(null); setSelected([]); }}
        issue={err instanceof RemoteVideoError ? err : undefined}
        disabled={importing}
        excludeProjectId={project.id}
        existingHashes={initialHashes.current}
        variant="modal"
      />
      {err instanceof RemoteVideoError
        ? err.hint && <p className="mt-2 text-xs text-muted">{err.hint}</p>
        : <InlineError>{err}</InlineError>}
    </Modal>
  );
}
