import { exportSaveFailureReason, fullRenderContext, ScarletApiError, type Render, type RenderRequest } from "@scarlet/shared";
import { snapToFrame, timelineDuration } from "@scarlet/timeline";
import { create } from "zustand";
import { cachedComputer, deviceCall } from "./linkedDevices";
import { exportDownload, lastLinkedExport, rememberLinkedExport, type ExportDownload, type LinkedVideo } from "./exportDownload";
import { fileBaseName } from "./fileName";
import { fmtBytes } from "./format";
import { api, activeDevice, clientForDevice, errorMessage } from "./client";
import { connectionLost, forgetExport, matchingExport, pendingExports, rememberExport, recoverRender, waitForReconnect, type PendingExport } from "./exportRecovery";
import { appLog, withoutAddresses } from "./appLog";
import { desktop } from "./desktop";
import { renderCompletion } from "./renderCompletion";
import { recordCheckpoint } from "./usageCheckpoints";
import { useProjectStore, type ProjectData } from "../stores/project";
import { useUiStore } from "../stores/ui";

export interface ExportJob {
  file: ExportFile;
  context: string;
  version: string;
  projectSettings?: Render["projectSettings"];
  phase: "choosing" | "rendering" | "saving" | "interrupted";
  device?: string;
  /** Present only until the editor chooses automatic recovery. */
  resume?(): void;
  progress: number;
  /** The engine hasn't started the render: it was just asked for, or it waits behind others. There is no progress to show. */
  waiting?: boolean;
  /** Of the progress, the part sections an earlier render already encoded account for, and their length in seconds. */
  reused?: Render["reused"];
  /** Estimated seconds remaining to finish encoding uncached picture sections, once the pace is known. */
  remainingSeconds?: number;
  /** The finished export this one began after. Cancelling brings back this very result, so it doesn't pass for a new file. */
  before?: ExportResult;
  cancel(): void;
}

/** The percent the render's count stops at. It follows the picture only: the audio mix and the final join report nothing. */
export const PICTURE_DONE = 97;

/**
 * Whether an export's percent is moving. It isn't for a render that hasn't started, and not once the picture is done,
 * where the count stops through the audio mix and the final join. It is compared as it reads, so that figure never shows.
 */
export function exportCounting(job: ExportJob): boolean {
  const percent = Math.round(job.progress * 100);
  return job.phase === "rendering" && !job.waiting && percent > 0 && percent < PICTURE_DONE;
}

type SidecarTab = "captions" | "timeline";

interface SavedFile {
  path: string;
  context: string;
  device?: string;
  download?: ExportDownload;
  /** The mix a video is of. Not known for one an earlier Scarlet saved, or one picked up after a restart. */
  mix?: string;
  /** It holds only part of the video, so it doesn't make the video exported. */
  part?: true;
  /** A project's mixes share one result. Beside its last video stand the last of each other mix, and of the whole video when this is a part. Newest first. */
  others?: SavedFile[];
}

/**
 * How the last export ended. `context` is the video it was for: a saved file is the video's export only until the video
 * changes. `sidecar`: the file was the video's captions or timeline, or the folder for another app, not the video, so
 * it doesn't make the video exported; `video` is then the video's own last export, which still is. An export that
 * stopped keeps it the same way.
 */
export type ExportResult = { otherFiles?: Partial<Record<SidecarTab, SavedFile>> } & (
  | (SavedFile & { phase: "done"; sidecar?: SidecarTab; video?: SavedFile })
  /**
   * `seen`: the editor has had the reason in front of them, in the Export sheet. Until then the menu is marked for it.
   * `reported`: the reason as a problem report carries it, without the file's name, its folder or the engine's address.
   * `noRoom`: nothing was rendered, since the chosen drive looked too full. The size is an estimate and a drive can clear
   * space of its own, so the editor can go ahead.
   */
  | { phase: "failed"; error: string; reported?: string; recoveryFailed?: true; noRoom?: true; file: ExportFile; context: string; seen?: boolean; video?: SavedFile }
);
export type ExportState = ExportJob | ExportResult;

/**
 * The video's own last export, the file and the video it was of. A caption or timeline file saved since doesn't take
 * its place: Export said "Exported · Interview.vtt" and stopped saying the video hadn't been exported (2026-11-26).
 * Nor does the folder for another app, or an export that stopped: the file saved before is still the video's.
 */
export function videoExport(state: ExportState | undefined): SavedFile | undefined {
  if (state?.phase === "failed") return state.video;
  if (state?.phase !== "done") return undefined;
  if (state.sidecar) return state.video;
  const { path, context, mix, part, others, device, download } = state;
  return { path, context, mix, part, others, ...(device && { device }), ...(download && { download }) };
}

/** The project's video files that are still their mix's last, the newest first. */
export function videoExports(state: ExportState | undefined): SavedFile[] {
  const last = videoExport(state);
  return last ? [last, ...last.others ?? []] : [];
}

/** What a saved video is of. */
type Subject = Pick<SavedFile, "context" | "mix" | "part">;

/** Without the project, as after a restart, nothing says how long the video is: a range counts as a part of it. */
function subjectOf({ range }: ExportFile["video"], context: string, data?: ProjectData): Subject {
  if (!data) return { context, part: range && true };
  const { project: { branchId, branch, settings }, timeline } = data;
  const whole = !range || (!!timeline && range.start <= 0 && range.end >= snapToFrame(timelineDuration(timeline), settings.fps));
  return { context, mix: branchId ?? branch ?? "main", part: whole ? undefined : true };
}

/**
 * What stays beside a video just saved. It takes the place of its own mix's last one, or of one of the same video whose
 * mix isn't known, but a part never takes the whole video's.
 */
function staysBeside<T extends Subject & { others?: T[] }>({ context, mix, part }: Subject, last: T | undefined): T[] {
  return (last ? [last, ...last.others ?? []] : [])
    .filter(file => (part && !file.part) || (file.mix !== mix && (file.mix || file.context !== context)))
    .map(file => ({ ...file, others: undefined }));
}

// Keep a requested export alive if the editor opens a different project during the render.
export const useExports = create<{ jobs: Record<string, ExportState | undefined> }>(() => ({ jobs: {} }));

/** A copy of a project on a second computer can have exactly the same id. */
export function exportJobKey(projectId: string, device = activeDevice) {
  return device ? JSON.stringify([device, projectId]) : projectId;
}

function linkedFile(host: string, video: LinkedVideo, path = video.name): SavedFile {
  const { context, mix, part, others } = video;
  return { path, context, mix, part, others: others?.map(other => linkedFile(host, other)),
    device: cachedComputer(host).name, download: exportDownload(host, video) };
}

function previousLinkedResult(host: string, projectId: string): ExportResult | undefined {
  if (!host) return;
  const video = lastLinkedExport(host, projectId);
  if (video) return { phase: "done", ...linkedFile(host, video) };
}

export function restoreLinkedExport(projectId: string) {
  const key = exportJobKey(projectId);
  if (useExports.getState().jobs[key]) return;
  const prior = previousLinkedResult(activeDevice, projectId);
  if (prior) useExports.setState(s => ({ jobs: { ...s.jobs, [key]: prior } }));
}

/** The Export sheet is showing why a project's export stopped. */
export function exportFailureSeen(key: string) {
  useExports.setState(s => {
    const job = s.jobs[key];
    return job?.phase === "failed" && !job.seen ? { jobs: { ...s.jobs, [key]: { ...job, seen: true } } } : s;
  });
}

export interface ExportFile {
  /** The name the native Save dialog opens on. Once the editor has picked a file there, that file's name. */
  name: string;
  /** `folder`: the timeline files, captions and a copy of the footage, for finishing the edit in another app. */
  format: "mp4" | "otio" | "srt" | "vtt" | "folder";
  video: Pick<RenderRequest, "kind" | "quality" | "range" | "exportOptions">;
  /** Caption track to write. Omitted for video and timeline files. */
  trackId?: string;
  /** Add aligned WAV files to a timeline folder only. */
  includeProcessedAudio?: boolean;
  onHost?: boolean;
  /** About how large the file will be. Left out when nothing says, or the editor chose to export without the room. */
  expectedBytes?: number;
}

export function exportRoute(format: ExportFile["format"]) {
  return format === "mp4" ? "render" : format === "folder" ? "handoff" : format;
}

/** What the app says of a save when the engine stopped answering or sending: not there, or cut off part-way. */
const ENGINE_WENT = /^Not connected to the engine$|^The export stopped arriving from the engine\.$|^error (sending request|decoding response body)|request or response body error|Scarlet isn’t responding right now\.|That computer isn’t reachable right now\.|Couldn’t reach the device\.|Failed to fetch|Load failed|NetworkError/;

// Match the statuses for which the native downloader retains a partial file.
const TEMPORARY_RESPONSE = /^The engine could not deliver the file \((?:408|429|50[0234])\b/;
const SAVE_ATTEMPTS = 4;

/** The engine was unreachable, as it is while Scarlet quits or restarts its engine. */
const unreachable = (err: unknown) => !(err instanceof ScarletApiError) || err.status === 502 || err.status === 503 || err.status === 504;

export function exportFile(project: ProjectData, file: ExportFile) {
  const version = project.project.head;
  if (!version) return Promise.resolve();
  return run(project.id, file, fullRenderContext(project.project), version, project);
}

/**
 * Pick up the exports the engine still owes the editor: ones that were rendering or saving when
 * Scarlet quit or the window reloaded. The engine has requeued their renders under the same ids.
 */
export async function resumeExports() {
  // A request interrupted before the other computer answered may exist only here.
  // Restore the editor's choice even if that computer still cannot answer at launch.
  const pending = pendingExports();
  for (const saved of pending) {
    const { projectId, request, settings } = saved;
    // One its computer accepted comes with what that computer owes, below.
    if (saved.mode === "cancelled" || saved.mode === "accepted") continue;
    const current = useExports.getState().jobs[exportJobKey(projectId, saved.device)];
    if (current && "cancel" in current) continue;
    const { owner: _owner, version, export: destination, ...video } = request;
    const context = fullRenderContext({ id: projectId, head: version, settings });
    void run(projectId, { name: destination.name, format: "mp4", video, onHost: destination.onHost },
      context, version, undefined, undefined, saved);
  }
  const sourceDevice = activeDevice;
  // The window can come to another computer's project, or to Projects, with nothing but what is saved. An export under
  // way on this computer, or on one that accepted it, is still finished from there.
  const owed = pending.filter(p => p.mode === "accepted" || p.mode === "cancelled");
  const others = new Set(["", ...owed.map(p => p.device)]);
  for (const device of others) if (device !== sourceDevice) void resumeInBackground(device);
  let renders: Render[];
  try {
    ({ renders } = await api.exports());
  } catch (error) {
    if (!sourceDevice || !connectionLost(error, sourceDevice)) throw error;
    // A linked project's first read can beat the reconnect. Do not strand an accepted
    // export or submit a new render. An unconfirmed request still waits for approval.
    if (owed.some(p => p.device === sourceDevice)) {
      void resumeInBackground(sourceDevice, true);
    }
    return;
  }
  for (const saved of pending) {
    if (saved.mode === "cancelled" && saved.device === sourceDevice) await releaseCancelled(saved, renders);
  }
  pickUp(renders, sourceDevice, pending);
}

/** Keep only one background retry per computer, including when its own project is offline. */
const asking = new Set<string>();

async function resumeInBackground(device: string, retry = false) {
  if (asking.has(device)) return;
  asking.add(device);
  try {
    for (let delay = 1500; ; delay = Math.min(delay * 2, 60_000)) {
      if (retry) {
        // A project hears its own socket reopen. Projects hears a change in the list of computers.
        await waitForReconnect(new AbortController().signal, delay,
          device === activeDevice ? "scarlet:reconnected" : "scarlet:device-change");
      }
      const pending = pendingExports();
      let renders: Render[];
      try {
        ({ renders } = await clientForDevice(device).exports());
      } catch (error) {
        if (!connectionLost(error, device)) return;
        retry = true;
        continue;
      }
      for (const saved of pending) {
        if (saved.mode === "cancelled" && saved.device === device) await releaseCancelled(saved, renders);
      }
      pickUp(renders, device, pending);
      return;
    }
  } finally { asking.delete(device); }
}

/** Follow what a computer owes. `pending` was read before it was asked. */
function pickUp(renders: Render[], device: string, pending: PendingExport[]) {
  for (const saved of pending) {
    // Settled from another window.
    if (saved.mode === "accepted" && saved.device === device && !matchingExport(renders, saved)) forgetExport(saved.request.owner);
  }
  for (const render of renders) {
    const kept = render.export;
    // Only an export under way stands in the way. One shown as failed may still be owed by the engine: it is picked up.
    const shown = useExports.getState().jobs[exportJobKey(render.projectId, device)];
    if (!kept || pending.some(p => p.mode !== "accepted" && p.device === device && p.request.owner === kept.owner) || (shown && "cancel" in shown)) continue;
    // Only its own project says why it stopped.
    if (device !== activeDevice && (render.state === "failed" || render.state === "cancelled")) continue;
    const video: ExportFile["video"] = { kind: render.kind, quality: render.quality ?? "delivery" };
    if (render.range) video.range = render.range;
    if (render.exportOptions) video.exportOptions = render.exportOptions;
    const context = fullRenderContext({ id: render.projectId, head: render.version, settings: render.projectSettings! });
    void run(render.projectId, { name: kept.name, format: "mp4", video, ...(kept.onHost && {onHost:true}) }, context, render.version, undefined, render, undefined, device);
  }
}

// If the start reply was lost, look up the job even when cancellation came after
// reconnection. A computer still offline gets this cancellation on the next check.
async function releaseCancelled(saved: PendingExport, renders?: Render[]) {
  try {
    const engine = saved.device === activeDevice ? api : clientForDevice(saved.device);
    const id = saved.renderId ?? matchingExport(renders ?? (await engine.exports()).renders, saved)?.id;
    if (id) await engine.releaseRender(id, saved.request.owner);
    forgetExport(saved.request.owner);
  } catch { /* Keep the cancellation until its computer can acknowledge it. */ }
}

async function run(projectId: string, file: ExportFile, context: string, version: string, project?: ProjectData, resumed?: Render, restored?: PendingExport, device = restored?.device ?? activeDevice) {
  const key = exportJobKey(projectId, device);
  // The window can go on to the library or a different computer. Never send a retry there.
  const engine = () => device === activeDevice ? api : clientForDevice(device);
  // Recovery can start in the library, before opening the project restores its last saved video.
  const prior = useExports.getState().jobs[key] ?? previousLinkedResult(device, projectId);
  // How it ended, without where it went: the project, the kind of file, a left-over one, and how long it took.
  const began = performance.now();
  const said = (event: string, level?: "warn") =>
    appLog("export", event, { project: projectId, format: file.format, resumed: resumed ? true : undefined, ms: Math.round(performance.now() - began) }, { level });
  if (prior && "cancel" in prior) { said("ignored"); return; }
  // The video's own export before this one: a file that isn't the video, or an export that stops, leaves it standing.
  const exported = videoExport(prior);
  const otherFiles = prior?.otherFiles;
  const before: ExportResult | undefined = prior?.phase === "done" ? prior
    : exported && { phase: "done", ...exported, ...(otherFiles && { otherFiles }) };
  const subject = subjectOf(file.video, context, project);
  let linkedVideo: LinkedVideo | undefined;
  const route = exportRoute(file.format);
  let result: ExportResult | undefined;
  let ticket: number | null = restored?.request.export.ticket ?? resumed?.export?.ticket ?? null;
  let handoffStaging: string | undefined;
  const wait = new AbortController();
  let cancelled = false;
  let keepPending = false;
  let unseen = false;
  let unrecorded = false;
  const owner = restored?.request.owner ?? resumed?.export?.owner ?? crypto.randomUUID();
  let ownedId = restored?.renderId ?? resumed?.id;
  let pending = restored;
  const onHost = !!device && file.format === "mp4" && file.onHost;
  let job: ExportJob = { file, context, version, device, projectSettings: restored?.settings ?? resumed?.projectSettings ?? project?.project.settings,
    phase: restored ? "interrupted" : resumed ? "rendering" : "choosing", progress: restored?.progress ?? resumed?.progress ?? 0, reused: resumed?.reused, remainingSeconds: resumed?.remainingSeconds, before, cancel };

  function update(change: Partial<ExportJob>) {
    job = { ...job, ...change };
    useExports.setState(s => ({ jobs: { ...s.jobs, [key]: job } }));
  }
  function finish(outcome?: ExportResult) {
    useExports.setState(s => {
      if (s.jobs[key] !== job) return s;
      if (outcome) {
        const saved = outcome.phase === "done" && outcome.sidecar
          ? { ...otherFiles, [outcome.sidecar]: { path: outcome.path, context: outcome.context } }
          : otherFiles;
        return { jobs: { ...s.jobs, [key]: saved ? { ...outcome, otherFiles: saved } : outcome } };
      }
      // An export given up, also after one that stopped, leaves the video's own export, if it had one, as it was.
      if (before) return { jobs: { ...s.jobs, [key]: before } };
      const jobs = { ...s.jobs };
      delete jobs[key];
      return { jobs };
    });
  }
  async function discard() {
    const chosen = ticket;
    ticket = null;
    if (chosen !== null && !onHost) await desktop.discardVideoExport(chosen).catch(() => undefined);
  }
  function cancel() {
    if (cancelled || useExports.getState().jobs[key] !== job) return;
    said("cancelled");
    cancelled = true;
    wait.abort();
    if (pending) {
      const stopped: PendingExport = { ...pending, renderId: ownedId, mode: "cancelled" };
      rememberExport(stopped);
      void releaseCancelled(stopped);
    } else if (ownedId) void engine().releaseRender(ownedId, owner).catch(() => {});
    finish();
    void discard();
  }
  update({});
  // Hold the original export open while the editor decides. Reconnecting by itself
  // must not start a second render or settle the one awaiting that decision.
  async function reconnect(saved: PendingExport): Promise<Render | undefined> {
    saved.progress = job.progress;
    saved.renderId = ownedId;
    rememberExport(saved);
    if (saved.mode === "ask") {
      said("interrupted", "warn");
      void desktop.alertExportInterrupted().catch(() => {});
      await new Promise<void>(resolve => {
        const abort = () => resolve();
        const resume = () => {
          if (cancelled || saved.mode !== "ask") return;
          saved.mode = "automatic";
          rememberExport(saved);
          wait.signal.removeEventListener("abort", abort);
          update({ resume: undefined });
          resolve();
        };
        wait.signal.addEventListener("abort", abort, { once: true });
        update({ phase: "interrupted", resume, remainingSeconds: undefined });
      });
    } else {
      // A link can be up for the status check and drop again on every transfer.
      const interruptedAgain = job.phase !== "interrupted";
      update({ phase: "interrupted", resume: undefined, remainingSeconds: undefined });
      if (interruptedAgain) await waitForReconnect(wait.signal);
    }
    if (cancelled) return;
    // The window can have restarted or another window may have settled this ticket.
    if (!onHost) await desktop.keepVideoExport(saved.request.export.ticket);
    return recoverRender(saved, engine, wait.signal);
  }
  let path = resumed?.export?.path;
  let noRoom: true | undefined;
  try {
    if (!resumed && !restored) {
      // The native Save dialog asks for the file's name and its folder. The ticket is the app's permission to write it.
      const choice = onHost ? { ticket: 0, path: file.name } : await desktop.chooseVideoExport(file.name);
      if (!choice) {
        recordCheckpoint({ event: "export.destination_cancelled", route });
        said("dialog-cancelled");
        return;
      }
      ticket = choice.ticket;
      path = choice.path;
      file = { ...file, name: path.split(/[\\/]/).pop() || file.name };
      update({ file });
      // The native chooser can be open during a restore or a format change.
      const active = useProjectStore.getState().current;
      if (device !== activeDevice || !project || !active || fullRenderContext(active.project) !== fullRenderContext(project.project)) {
        throw new Error("The video changed. Export again to use the latest version.");
      }
      // Say so now, not when the finished video doesn't fit an hour later.
      const free = "freeBytes" in choice ? choice.freeBytes : undefined;
      if (file.expectedBytes && free !== undefined && free < file.expectedBytes) {
        noRoom = true;
        throw new Error(`This video needs about ${fmtBytes(file.expectedBytes)} and that drive has ${fmtBytes(free)} free. Make room, or export to another drive.`);
      }
    }
    if (ticket === null) throw new Error("Export destination expired");
    if (!resumed && !restored) recordCheckpoint({ event: "export.started", route });
    // A new export is under way, so clear any earlier completion strip until this one finishes.
    const ui = useUiStore.getState();
    ui.dismissExportNotice();
    if (ui.exportStarNotice === "visible") ui.dismissExportStar();
    if (file.format === "folder") {
      update({ phase: file.includeProcessedAudio ? "rendering" : "saving", remainingSeconds: undefined });
      // The timeline files link the copies where the folder will be, so the engine is told where that is.
      const { files, staging } = file.includeProcessedAudio
        ? await engine().handoff(projectId, version, path!, true, wait.signal)
        : await engine().handoff(projectId, version, path!);
      handoffStaging = staging;
      if (cancelled) return;
      if (file.includeProcessedAudio) update({ phase: "saving" });
      const saved = await desktop.finishFolderExport(ticket, files);
      ticket = null;
      result = { phase: "done", path: saved, context: job.context, sidecar: "timeline", ...(exported && { video: exported }) };
      return;
    }
    let url: () => string;
    // Waits until the engine answers again.
    let engineBack = async () => {
      while (!cancelled && !await engine().me().then(() => true, err => { if (unreachable(err)) return false; return true; })) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    };
    if (file.format === "otio") {
      url = () => engine().otioUrl(projectId, version);
    } else if (file.format === "srt" || file.format === "vtt") {
      const captions = {
        ...(file.trackId ? { trackId: file.trackId } : {}),
        ...(file.video.range ? { start: file.video.range.start, end: file.video.range.end } : {}),
      };
      url = () => file.format === "srt" ? engine().srtUrl(projectId, version, captions) : engine().vttUrl(projectId, version, captions);
    } else {
      if (!restored && !resumed) update({ phase: "rendering", waiting: true });
      if (!restored && !resumed && !onHost) await desktop.keepVideoExport(ticket);
      if (cancelled) return;
      // The linked computer needs the name and ticket, never the local folder, even on a retry.
      const destination = { name: file.name, ticket, ...(!device && { path }), ...(onHost && { onHost: true }) };
      const request = { ...file.video, version, owner, export: destination };
      pending ??= { projectId, device, request, settings: job.projectSettings!, mode: "ask", progress: job.progress };
      let render = resumed;
      if (restored) {
        render = await reconnect(restored);
      } else if (!render) {
        // Also cover closing Scarlet while the remote request is in flight.
        if (device) rememberExport(pending);
        try {
          render = (await engine().requestRender(projectId, request)).render;
        } catch (error) {
          if (cancelled || !connectionLost(error, device)) throw error;
          render = await reconnect(pending);
        }
      }
      if (!render) return;
      if (ownedId && ownedId !== render.id) throw new Error("The export no longer matches the video.");
      const id = ownedId = render.id;
      if (cancelled) {
        await engine().releaseRender(id, owner);
        forgetExport(owner);
        return;
      }
      // Remember the computer as well as the job while it runs. The editor may go back to Projects
      // or reopen Scarlet on a different computer's project.
      pending.renderId = id;
      if (pending.mode === "automatic") rememberExport(pending);
      else if (device) rememberExport({ ...pending, mode: "accepted" });
      update({ phase: "rendering", waiting: true, resume: undefined });
      for (;;) {
        if (cancelled) return;
        if (render.id !== id || render.projectId !== projectId || render.version !== version || render.kind !== file.video.kind ||
            render.quality !== file.video.quality ||
            (render.projectSettings && fullRenderContext({ id: projectId, head: version, settings: render.projectSettings }) !== job.context) ||
            render.range?.start !== file.video.range?.start || render.range?.end !== file.video.range?.end ||
            render.exportOptions?.height !== file.video.exportOptions?.height ||
            !!render.exportOptions?.bestQuality !== !!file.video.exportOptions?.bestQuality ||
            !!render.exportOptions?.omitCaptions !== !!file.video.exportOptions?.omitCaptions) {
          throw new Error("The export no longer matches the video.");
        }
        if (render.state === "done") break;
        if (render.state === "failed" || render.state === "cancelled") throw new Error(render.error || "The render stopped.");
        update({ progress: render.progress, reused: render.reused, remainingSeconds: render.remainingSeconds, waiting: render.state === "queued" });
        const completed = await renderCompletion(projectId, id, 750, wait.signal, next => {
          update({ progress: next.progress, reused: next.reused, remainingSeconds: next.remainingSeconds, waiting: next.state === "queued" });
        }, device);
        if (cancelled) return;
        // Keep waiting while the engine restarts. It resumes this render under the same id.
        try {
          render = completed ?? (await engine().render(id)).render;
        } catch (err) {
          if (cancelled) return;
          if (connectionLost(err, device)) {
            const found = await reconnect(pending);
            if (cancelled || !found) return;
            render = found;
            update({ phase: "rendering", resume: undefined });
          } else if (!unreachable(err)) throw err;
        }
      }
      // The engine may be back at another address by the time the file is read again.
      url = () => engine().renderFileUrl(id);
      engineBack = async () => {
        while (!cancelled) {
          try {
            await engine().render(id);
            return;
          } catch (err) {
            if (connectionLost(err, device) || !unreachable(err)) throw err;
            await waitForReconnect(wait.signal, 1000);
          }
        }
      };
    }
    update({ phase: "saving", remainingSeconds: undefined });
    let saved: string;
    for (let attempt = 1; ; attempt++) {
      try {
        if (onHost) {
          const response = await deviceCall<{ path: string; downloadId?: string }>(`/exports/${device}`, "POST", { renderId: ownedId, owner });
          saved = response.path;
          linkedVideo = { name: fileBaseName(saved), ...subject, renderId: ownedId!, downloadId: response.downloadId };
        } else {
          saved = await desktop.finishVideoExport(ticket, url());
        }
        break;
      } catch (err) {
        if (cancelled) return;
        // A native transfer reports an interrupted stream in words. Ask the engine
        // whether this was a dropped link before counting it as a failed save.
        if (!connectionLost(err, device)) {
          const temporary = TEMPORARY_RESPONSE.test(errorMessage(err));
          if (!temporary && !ENGINE_WENT.test(errorMessage(err))) throw err;
          try {
            await engineBack();
            if (cancelled) return;
            if (attempt >= SAVE_ATTEMPTS) throw err;
            if (temporary) {
              await waitForReconnect(wait.signal, 1000 * 2 ** (attempt - 1));
              if (cancelled) return;
            }
            continue;
          } catch (probe) {
            if (cancelled || !connectionLost(probe, device)) throw probe;
          }
        }
        if (!pending) throw err;
        const found = await reconnect(pending);
        if (cancelled || !found) return;
        if (found.id !== ownedId || found.state !== "done") throw new Error("The export no longer matches the video.");
        attempt = 0;
        update({ phase: "saving", resume: undefined });
      }
    }
    ticket = null;
    if (file.format === "mp4") {
      const others = staysBeside(subject, exported);
      result = { phase: "done", ...(linkedVideo ? linkedFile(device, linkedVideo, saved) : { path: saved, ...subject }), ...(others.length > 0 && { others }) };
    } else result = { phase: "done", path: saved, context: job.context,
      sidecar: file.format === "otio" ? "timeline" : "captions", ...(exported && { video: exported }) };
  } catch (err) {
    const message = errorMessage(err);
    // Another window is saving the file: it resumed this export, whichever window started it, and it settles it.
    keepPending = message === "Export is already saving in another Scarlet window.";
    if (keepPending) { said("other-window"); return; }
    // The app couldn't read its record of where exports go. The failure is shown, so the export is let go even if
    // the engine can't hear: a later launch must never save it over whatever the editor has put there since.
    unrecorded = message === "Export destinations could not be saved or read.";
    // A resumed export whose destination is gone was already saved or discarded before the restart.
    const settled = resumed && message === "Export destination expired";
    if (settled && !cancelled) said("expired");
    if (!cancelled && !settled) {
      // Where it stopped and why. Never the file's name or where it was going (the editor typed those), nor the
      // folder, which a failure can name by another file in it, nor the address the file was read from.
      const cut = path ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : -1;
      let error = message;
      for (const own of [path, cut > 0 ? path!.slice(0, cut) : "", path?.slice(cut + 1), file.name]) if (own) error = error.split(own).join("…");
      error = withoutAddresses(error);
      // The sheet shows the editor the reason as it came. A report of it goes to someone else, so it carries this one.
      result = { phase: "failed", error: message, reported: error, file, context: job.context,
        ...(pending?.mode === "automatic" && { recoveryFailed: true }), ...(noRoom && { noRoom }), ...(exported && { video: exported }) };
      // Nothing on this page says why it stopped. Left saved, it is picked up again once the window is on its computer, and stops there.
      unseen = device !== activeDevice && !result.recoveryFailed && !unrecorded;
      if (error.length > 300) error = `${error.slice(0, 299)}…`;
      appLog("error", "export", { phase: job.phase, format: file.format, resumed: resumed ? true : undefined, error }, { level: "warn" });
    }
  } finally {
    if (pending && !cancelled && !unseen) forgetExport(owner);
    if (handoffStaging) await deviceCall("/handoffs/"+handoffStaging,"DELETE").catch(()=>{});
    if (result?.phase === "done") {
      recordCheckpoint({ event: "export.saved", route });
      said("done");
    } else if (result?.phase === "failed" && job.phase === "saving") {
      recordCheckpoint({ event: "export.save_failed", route, failureReason: exportSaveFailureReason(result.error) });
    }
    finish(result);
    if (result?.phase === "done") {
      if (device && file.format === "mp4") {
        const beside = staysBeside(subject, lastLinkedExport(device, projectId));
        const [last, ...others] = linkedVideo ? [linkedVideo, ...beside] : beside;
        rememberLinkedExport(device, projectId, last && { ...last, others });
      }
      const { path, device: computerName, download } = result;
      useUiStore.getState().showExportNotice({ path, format: file.format, context: job.context, projectId, ...(computerName && { device: computerName, download }) });
      if (file.format === "mp4") useUiStore.getState().offerExportStar();
    }
    // Tell the engine the export is settled. If it can't hear, leave the destination for the next launch to finish.
    if (!keepPending && !unseen) {
      const released = !ownedId || cancelled || await engine().releaseRender(ownedId, owner).then(() => true, () => false);
      if (released || unrecorded) await discard();
    }
  }
}
