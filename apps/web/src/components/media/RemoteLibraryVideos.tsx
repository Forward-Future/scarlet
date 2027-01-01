import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { DeviceIdentity, FolderVideoItem, LibraryMediaProject, LibraryMediaResponse, VideoDirectory } from "@scarlet/shared";
import { isMissingRouteError, ScarletApiError } from "@scarlet/shared/clientTransport";
import type { MediaAsset, Project } from "@scarlet/timeline";
import type { ScarletApi } from "../../lib/api";
import { errorMessage } from "../../lib/client";
import { matchAddedClip } from "../../lib/firstClipFormat";
import { clock, fmtBytes, plural } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import { ComputerIcon } from "../ui/ComputerIcon";
import { Icon, InlineError, Modal, Spinner, type IconName } from "../ui/primitives";

const DIRECTORY_ICONS: Readonly<Record<string, IconName>> = {
  folder: "folder",
  film: "film",
  download: "download",
  monitor: "monitor",
  home: "home",
  drive: "drive",
};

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

function mayNeedPermission(error: unknown) {
  return error instanceof ScarletApiError && error.code === "video_folder_unavailable" &&
    Boolean(error.details && typeof error.details === "object" && "mayNeedPermission" in error.details && error.details.mayNeedPermission === true);
}

export function remoteLibraryError(error: unknown, deviceName: string, browsing = false): string {
  const folder = browsing ? "This folder" : "The video folder";
  switch (videoProblem(error)) {
    case "timeout": return mayNeedPermission(error)
      ? `${folder} on ${deviceName} didn’t respond in time. Check ${deviceName} in case macOS is waiting for permission to open it.`
      : `${folder} on ${deviceName} didn’t respond in time.`;
    case "permission": return `Scarlet needs permission to read ${folder.toLowerCase()} on ${deviceName}. Check folder access there.`;
    case "offline": return `Scarlet can’t reach ${deviceName}. Check its connection.`;
    case "slow": return `${deviceName} didn’t respond in time. Check its connection.`;
  }
  if (isMissingRouteError(error, message => message.startsWith("no route for "))) {
    return `Update Scarlet on ${deviceName} to see its videos here.`;
  }
  return errorMessage(error);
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
  // Written for the computer it happened on. Shown here as it is, it sends the editor to this one's Settings.
  if (/\binstall (?:the )?ffmpeg\b[^]*\brestart scarlet\b/i.test(message)) {
    return new Error(`Install FFmpeg on ${deviceName} in Settings > Media, then restart Scarlet there and try again.`);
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

function RemoteVideoThumb({ client, video, canCheck, eager, onFailure }: {
  client: ScarletApi;
  video: RemoteVideoItem;
  canCheck?: boolean;
  eager?: boolean;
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
      <img ref={img => { if (img?.complete && img.naturalWidth > 0 && !loaded) setLoaded(true); }}
        src={src} alt="" draggable={false} loading={eager ? "eager" : "lazy"} className={loaded ? undefined : "opacity-0"}
        onLoad={() => setLoaded(true)} onError={() => void diagnose()} />
    </span>
  );
}

/**
 * Videos in a linked computer’s shared folders and projects, for New project and Media.
 */
export function RemoteLibraryVideos(props: Parameters<typeof VideoPicker>[0]) {
  return <VideoPicker key={props.device.id} {...props} />;
}

function VideoPicker({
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
  const [trail, setTrail] = useState<VideoDirectory[]>([]);
  const [offset, setOffset] = useState(0);
  const [preview, setPreview] = useState<string>();
  const [showMore, setShowMore] = useState(false);
  const moreId = useId();
  const directory = trail.at(-1)?.id;
  function navigate(next: VideoDirectory[], start = 0) {
    setData(null);
    setError(null);
    setReload(n => n + 1);
    setTrail(next);
    setOffset(start);
    setPreview(undefined);
    setShowMore(false);
    setQuery("");
  }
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
    let live = true;
    setData(null);
    setFailedPreviews(new Map());
    setError(null);
    client.libraryMedia(directory, offset)
      .then(res => {
        if (!live) return;
        if (copyToThisDevice && !res.canSendVideos) {
          setError(`Update Scarlet on ${device.name} to copy videos from it.`);
          return;
        }
        setData(res);
      })
      .catch(err => { if (live) setError(directory && err instanceof ScarletApiError && err.code === "not_found"
        ? "This folder is no longer available. Go back to Folders and refresh." : remoteLibraryError(err, device.name, Boolean(directory))); });
    return () => { live = false; };
  }, [client, device.id, device.name, reload, copyToThisDevice, directory, offset]);

  const videos = useMemo(
    () => (data ? collectRemoteVideos(data.projects, { folderVideos: data.folderVideos, excludeProjectId, existingHashes }) : []),
    [data, excludeProjectId, existingHashes],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return videos;
    return videos.filter(v => v.name.toLowerCase().includes(q) || v.projectName.toLowerCase().includes(q));
  }, [videos, query]);

  const filtering = query.trim().length > 0;
  const folders = (data?.directories ?? []).filter(folder => folder.name.toLowerCase().includes(query.trim().toLowerCase()));
  const primaryFolders = folders.filter(folder => folder.group !== "drives" && folder.group !== "more");
  const driveFolders = folders.filter(folder => folder.group === "drives");
  const moreFolders = folders.filter(folder => folder.group === "more");
  const hasGroups = (data?.directories ?? []).some(folder => folder.group === "drives" || folder.group === "more");
  const listedDirCount = (data?.directories ?? []).filter(folder => folder.group !== "more").length;
  const navigation = useRef<HTMLElement>(null);
  useEffect(() => {
    if (navigation.current) navigation.current.scrollLeft = navigation.current.scrollWidth;
  }, [directory]);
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

      {(directory || data?.canBrowseFolders) && (
        <nav ref={navigation} className="remote-folders" aria-label="Video location">
          <button type="button" disabled={disabled} aria-current={!directory} onClick={() => navigate([])}>Library</button>
          <button type="button" disabled={disabled} aria-current={directory === "root"}
            onClick={() => navigate([{ id: "root", name: "Folders" }])}>Folders</button>
          {trail.slice(1).map((folder, i) => (
            <button type="button" key={folder.id} disabled={disabled} title={folder.name}
              aria-current={folder.id === directory} onClick={() => navigate(trail.slice(0, i + 2))}>› {folder.name}</button>
          ))}
        </nav>
      )}
      {data?.folderWarning && <p className="remote-library-state">{data.folderWarning}</p>}
      {unlisted.length > 0 && <ul className="max-h-28 overflow-y-auto px-3 py-1 text-xs" aria-label={directory ? "Other selected videos" : "Selected videos no longer listed"}>
        {unlisted.map(video => <li key={video.importId} className="flex items-center gap-2 py-1">
          <span className="min-w-0 flex-1 truncate" title={video.name}>{video.name}</span>
          <span className="text-muted">{directory || video.id.startsWith("bv_") ? "Selected" : "No longer listed"}</span>
          <button type="button" className="btn-icon" title="Remove" aria-label={`Remove ${video.name} from selection`}
            disabled={disabled} onClick={() => onRemove(video.importId)}><Icon name="x" size={11} /></button>
        </li>)}
      </ul>}
      {(listedDirCount + videos.length > 5 || query) && (
        <div className="remote-library-search">
          <Icon name="search" size={12} />
          <input
            type="search"
            value={query}
            disabled={disabled}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
            placeholder={directory ? "Filter this page…" : "Filter videos…"}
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
      ) : !directory && videos.length === 0 ? (
        <p className="remote-library-state">
          {data?.canBrowseFolders
            ? "No videos in the library. Open Folders to browse this computer."
            : excludeProjectId
            ? `No videos from other projects or folders on ${device.name} yet.`
            : `No videos in Scarlet on ${device.name} yet. Include more folders in Settings › Media on ${device.name}.`}
        </p>
      ) : filtered.length + folders.length === 0 ? (
        <p className="remote-library-state">{directory ? (query ? "No matches on this page." : "No folders or videos here.") : "No matching videos."}</p>
      ) : (
        <ul key={directory + ":" + offset} className={`remote-video-list${hasGroups ? " is-places" : ""}`} aria-label={`Videos on ${device.name}`}>
          {(() => {
            const renderFolder = (folder: VideoDirectory) => (
              <li key={`${folder.group ?? "primary"}:${folder.id}`} className="remote-video-row">
                <button type="button" className="remote-folder" disabled={disabled} onClick={() => navigate([...trail, folder])}>
                  <Icon name={(folder.icon && DIRECTORY_ICONS[folder.icon]) || "folder"} size={15} />
                  <span className="truncate">{folder.name}</span>
                  {folder.detail && <span className="remote-folder-detail">{folder.detail}</span>}
                  <span className="remote-folder-chev" aria-hidden="true"><Icon name="chevron" size={12} /></span>
                </button>
              </li>
            );
            return (
              <>
                {primaryFolders.map(renderFolder)}
                {driveFolders.length > 0 && (
                  <>
                    {primaryFolders.length > 0 && <li className="remote-folder-sep" role="separator" />}
                    <li className="remote-folder-heading" role="presentation">Drives</li>
                    {driveFolders.map(renderFolder)}
                  </>
                )}
                {moreFolders.length > 0 && (
                  <>
                    {(primaryFolders.length > 0 || driveFolders.length > 0) && <li className="remote-folder-sep" role="separator" />}
                    {filtering ? moreFolders.map(renderFolder) : (
                      <li role="presentation">
                        <button
                          type="button"
                          className="remote-more"
                          aria-expanded={showMore}
                          aria-controls={moreId}
                          disabled={disabled}
                          onClick={() => setShowMore(open => !open)}
                        >
                          <span className="remote-more-arrow" aria-hidden="true"><Icon name="chevron" size={11} /></span>
                          <span>More locations</span>
                        </button>
                        {showMore && <ul id={moreId} className="remote-more-list">{moreFolders.map(renderFolder)}</ul>}
                      </li>
                    )}
                  </>
                )}
              </>
            );
          })()}
          {filtered.map((video, index) => {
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
                    : <RemoteVideoThumb key={reload} client={client} video={video} canCheck={data?.canCheckFolderVideos} eager={index < 6}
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
                {directory && <button type="button" className="btn-quiet remote-open" aria-expanded={preview === video.id}
                  disabled={disabled} aria-label={`Preview ${video.name}`} onClick={() => setPreview(preview === video.id ? undefined : video.id)}>
                  {preview === video.id ? "Close" : "Preview"}
                </button>}
                {directory && preview === video.id && <FramePreview client={client} video={video} />}
              </li>
            );
          })}
        </ul>
      )}
      {(offset > 0 || data?.nextOffset !== undefined) && (
        <div className="remote-library-head">
          <button type="button" className="btn-quiet" disabled={!offset || disabled || loading} onClick={() => navigate(trail, Math.max(0, offset - 100))}>Previous</button>
          <span>Page {1 + offset / 100}</span>
          <button type="button" className="btn-quiet" disabled={disabled || data?.nextOffset === undefined} onClick={() => navigate(trail, data?.nextOffset)}>Next</button>
        </div>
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

function FramePreview({ client, video }: { client: ScarletApi; video: RemoteVideoItem }) {
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => { frame.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const [seconds, setSeconds] = useState(0);
  const [failed, setFailed] = useState(false);
  const seek = (time: number) => { setFailed(false); setSeconds(time); };
  return (
    <div ref={frame} className="remote-frame">
      {failed ? <span className="text-xs">Frame unavailable</span> :
        <img key={seconds} src={client.folderVideoFrameUrl(video.id, 640, seconds)} alt={video.name} onError={() => setFailed(true)} />}
      <div className="flex items-center justify-center gap-3 text-xs">
        <button type="button" className="btn-quiet" disabled={!seconds} onClick={() => seek(seconds - 1)}>−1 s</button>
        <span>{clock(seconds)}</span>
        <button type="button" className="btn-quiet" disabled={failed} onClick={() => seek(seconds + 1)}>+1 s</button>
      </div>
    </div>
  );
}
