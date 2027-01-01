import { requireVideoTools } from "../../lib/videoTools";
import type { DeviceIdentity } from "@scarlet/shared";
import type { MediaAsset, Project } from "@scarlet/timeline";
import { useMemo, useRef, useState } from "react";
import type { ScarletApi } from "../../lib/api";
import { clientForDevice, errorMessage } from "../../lib/client";
import { matchAddedClip } from "../../lib/firstClipFormat";
import { plural } from "../../lib/format";
import { deviceCall } from "../../lib/linkedDevices";
import { useProjectStore } from "../../stores/project";
import { computerChoice } from "../ui/ComputerIcon";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError, Modal, Spinner } from "../ui/primitives";
import { importRemoteVideos, RemoteLibraryVideos, RemoteVideoError, type RemoteVideoItem, type SelectedRemoteVideo } from "./RemoteLibraryVideos";

export interface LinkedVideo extends SelectedRemoteVideo {
  device: DeviceIdentity;
  source: RemoteVideoItem["source"];
  canCheckFolderVideos?: boolean;
}

/** Only the computer holding a file can resolve its ID. Keep each confirmed batch out of subsequent retries. */
export async function receiveLinkedVideos(
  projectId: string,
  selected: LinkedVideo[],
  queued: (deviceId: string) => void,
  destination?: string,
) {
  for (const source of new Set(selected.map(video => video.device.id))) {
    const videos = selected.filter(video => video.device.id === source)
      .map(({ id, source, importId }) => ({ id, source, importId }));
    await deviceCall("/receive", "POST", { source, projectId, videos, ...(destination && { destination }) });
    queued(source);
    window.dispatchEvent(new Event("scarlet:file-sends"));
  }
}

export function linkedVideoCopyNote(selected: readonly LinkedVideo[], destination?: Pick<DeviceIdentity, "id" | "name">) {
  const external = destination ? selected.filter(video => video.device.id !== destination.id).length : selected.length;
  if (!external) return null;
  if (!destination) return "Selected videos will be copied to this device.";
  return external === selected.length
    ? `Selected videos will be copied to ${destination.name}.`
    : `Videos from other computers will be copied to ${destination.name}.`;
}

export function unavailableVideoSource(devices: DeviceIdentity[], selected: LinkedVideo[]) {
  const missing = selected.find(video => !devices.some(device => device.id === video.device.id));
  return missing ? `${missing.device.name} is offline. Reconnect it or remove its videos to continue.` : null;
}

/** Switching libraries keeps the other selections visible and removable, including when a computer goes offline. */
export function LinkedVideos({
  devices,
  selected,
  onChange,
  disabled,
  expanded = true,
  copyToThisDevice = true,
  directDeviceId,
  directClient,
  excludeProjectId,
  existingHashes,
  issue,
}: {
  devices: DeviceIdentity[];
  selected: LinkedVideo[];
  onChange(videos: LinkedVideo[]): void;
  disabled: boolean;
  expanded?: boolean;
  copyToThisDevice?: boolean;
  /** Videos already on this computer are added directly without copying over the network. */
  directDeviceId?: string;
  directClient?: ScarletApi;
  excludeProjectId?: string;
  existingHashes?: ReadonlySet<string>;
  issue?: RemoteVideoError;
}) {
  const [chosen, setChosen] = useState<string>();
  const device = expanded ? devices.find(d => d.id === chosen) ?? devices[0] : undefined;
  const isDirect = !!device && device.id === directDeviceId;
  const peerClient = useMemo(() => device && !(isDirect && directClient) ? clientForDevice(device.id) : undefined, [device?.id, isDirect, directClient]);
  const client = isDirect && directClient ? directClient : peerClient;
  const here = selected.filter(video => video.device.id === device?.id);
  const elsewhere = selected.filter(video => video.device.id !== device?.id);
  const showsIssue = !!device && !!client && (isDirect || !directDeviceId);
  const remove = (item: LinkedVideo) => onChange(selected.filter(video => video !== item));
  const toggle = (video: RemoteVideoItem, canCheckFolderVideos?: boolean) => {
    if (disabled || video.alreadyInProject || !device) return;
    const item = here.find(v => v.id === video.id && v.source === video.source);
    if (item) remove(item);
    else onChange([...selected, { device, id: video.id, source: video.source, name: video.name, importId: crypto.randomUUID(), canCheckFolderVideos }]);
  };
  return <>
    {elsewhere.length > 0 && <ul aria-label="Selected videos from other computers" className="new-project-files">
      {elsewhere.map(video => <li key={video.importId}>
        <span>{video.name} <span className="text-dim">· {video.device.name}</span></span>
        <button type="button" className="new-project-file-remove" aria-label={`Remove ${video.name} from ${video.device.name}`}
          title="Remove" disabled={disabled} onClick={() => remove(video)}><Icon name="x" size={11} /></button>
      </li>)}
    </ul>}
    {device && client && <RemoteLibraryVideos
      key={device.id}
      device={device}
      client={client}
      selected={here}
      issue={showsIssue ? issue : undefined}
      onToggle={toggle}
      onRemove={importId => onChange(selected.filter(video => video.importId !== importId))}
      onClear={() => onChange(elsewhere)}
      disabled={disabled}
      excludeProjectId={isDirect ? excludeProjectId : undefined}
      existingHashes={existingHashes}
      copyToThisDevice={copyToThisDevice && !isDirect}
      devicePicker={devices.length > 1 ? <>
        <span className="shrink-0 font-normal text-muted">Videos from</span>
        <PreferenceSelect compact label="Videos from" value={device.id}
          disabled={disabled} options={devices.map(d => computerChoice(d.id, d, { connected: true }))} onChange={setChosen} />
      </> : undefined}
    />}
    {/* Another computer's videos are in view, so the one that failed is named below them, as when a filter hides it. */}
    {issue && !showsIssue && (
      <div className="remote-video-issue px-3 py-2" role="alert">
        <Icon name="warning" size={12} />
        <span>{issue.video.name} · {issue.label}</span>
      </div>
    )}
  </>;
}

export function LinkedVideosModal({ devices, destination, client, project, projectId, existingMedia, onClose }: {
  devices: DeviceIdentity[];
  destination?: DeviceIdentity;
  client?: ScarletApi;
  project?: Project;
  projectId: string;
  existingMedia: readonly MediaAsset[];
  onClose(): void;
}) {
  const [selected, setSelected] = useState<LinkedVideo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | RemoteVideoError | null>(null);
  const initialHashes = useRef<ReadonlySet<string> | null>(null);
  if (!initialHashes.current) {
    initialHashes.current = new Set(existingMedia.map(m => m.hash).filter((h): h is string => !!h));
  }
  const unavailable = unavailableVideoSource(devices, selected) ?? (!devices.length ? "No other computers are online." : null);
  const copyNote = destination ? linkedVideoCopyNote(selected, destination) : null;
  const add = async () => {
    if (busy || !selected.length || unavailable) return;
    setBusy(true);
    setError(null);
    const directFiles = destination ? selected.filter(video => video.device.id === destination.id) : [];
    const externalFiles = destination ? selected.filter(video => video.device.id !== destination.id) : selected;
    const matchFormat = destination && project && directFiles.length
      ? matchAddedClip(project, existingMedia.some(m => m.kind === "video"))
      : undefined;
    let importedAny = false;
    try {
      if (!destination && !await requireVideoTools()) return;
      if (destination && directFiles.length) {
        const directClient = client ?? clientForDevice(destination.id);
        await importRemoteVideos(directClient, projectId, directFiles, destination.name, {
          deferFormat: Boolean(matchFormat),
          onImported: (media, video) => {
            importedAny = true;
            useProjectStore.getState().upsertMedia(projectId, media);
            matchFormat?.add(media);
            setSelected(prev => prev.filter(item => item.importId !== video.importId));
          },
        });
      }
      if (externalFiles.length) {
        await receiveLinkedVideos(projectId, externalFiles, id => setSelected(prev => prev.filter(video => video.device.id !== id)), destination?.id);
      }
      // Asked for last: while videos are on their way, that computer waits to choose the best format of them all.
      if (matchFormat) await matchFormat.settle();
      onClose();
    } catch (e) {
      if (importedAny && matchFormat) await matchFormat.settle().catch(() => {});
      setError(e instanceof RemoteVideoError ? e : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const issue = !unavailable && error instanceof RemoteVideoError ? error : undefined;
  return <Modal open width={520} title="Videos from other computers" onClose={() => { if (!busy) onClose(); }} footer={<>
    <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
    <button type="button" className="btn-primary" disabled={busy || !selected.length || !!unavailable} onClick={() => void add()}>
      {busy && <Spinner className="size-3" />}{selected.length ? `Add ${plural(selected.length, "video")}` : "Add videos"}
    </button>
  </>}>
    <LinkedVideos devices={devices} directDeviceId={destination?.id} directClient={client} excludeProjectId={projectId}
      selected={selected} onChange={next => { setError(null); setSelected(next); }} disabled={busy} existingHashes={initialHashes.current} issue={issue} />
    {copyNote && <p className="mt-2 text-[12px] text-muted">{copyNote}</p>}
    {issue ? (
      issue.hint && <p className="mt-2 text-xs text-muted">{issue.hint}</p>
    ) : (
      <InlineError>{unavailable || (typeof error === "string" ? error : undefined)}</InlineError>
    )}
  </Modal>;
}
