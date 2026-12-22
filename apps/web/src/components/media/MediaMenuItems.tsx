import { useMemo } from "react";
import { cachedShare, type FileSend } from "@scarlet/shared";
import { pct, plural } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask, mediaProblems, mediaWarningLabel, transcriptionHold, transcriptionProgressLabel } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { useExportStatus } from "../review/ExportMenuItem";
import { MenuItem } from "../shell/WorkspaceNavigation";
import { Icon } from "../ui/primitives";
import { cachePercent, useSourceCaches, useSourceCachesValue } from "./sourceCaches";
import { sendStatus } from "./SendProgress";
import { useProjectTransfers } from "./useProjectTransfers";
import { useMediaProcessing } from "./useMediaProcessing";

/**
 * What's wrong with the project's media, in a few words, or nothing. A file Scarlet couldn't read or a transcription
 * that stopped is explained only in Media, so the Media button is marked until it's dealt with.
 * A transcription the pause stopped isn't one: it starts again on resume. A file that failed to import never became
 * the project's, so only Media's list of imports says why: `importProblem` names it and marks Media the same way.
 */
export function useMediaWarning(importProblem?: string): string | undefined {
  const media = useProjectStore(s => s.current?.media);
  const tasks = useProjectStore(s => s.current?.tasks);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  return useMemo(() => mediaWarningLabel(mediaProblems(tasks ?? [], media ?? [], paused)) ?? importProblem,
    [tasks, media, paused, importProblem]);
}

function mediaBatchDetail(items: ReadonlyArray<{ name: string }>, noun: string): string | undefined {
  if (items.length === 1) return items[0]!.name;
  return items.length > 1 ? plural(items.length, noun) : undefined;
}

/** Media shows the current batch of playback copies, weighted by duration. */
export function useVideoCaching() {
  const media = useProjectStore(s => s.current?.media) ?? [];
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const { caches } = useSourceCaches();
  const listed = media.flatMap(m => {
    const cache = caches.get(m.id);
    return m.kind === "video" && cache && (cache.state === "caching" || cache.queued || cache.finishedInBatch)
      ? [{ name: m.name, seconds: m.duration ?? 0, cache }] : [];
  });
  const pending = listed.filter(v => v.cache.state === "caching" || v.cache.queued);
  const active = !paused && listed.some(v => v.cache.state === "caching");
  const queued = !paused && !active && listed.some(v => v.cache.queued);
  const measured = listed.some(({ cache }) => cache.state === "ready" || (cache.state === "caching" && cache.progress != null));
  const progress = active && measured ? cachedShare(listed) : undefined;
  const percent = progress != null ? cachePercent({ progress }) : undefined;
  return {
    paused,
    active,
    queued,
    hasPending: pending.length > 0,
    progress,
    percent,
    detail: mediaBatchDetail(listed, "video"),
    pendingDetail: mediaBatchDetail(pending, "video"),
    label: !active ? undefined : percent ? `Caching ${percent}` : "Caching",
  };
}

/** The empty chat can reassure the editor during any video cache, including a later rebuild. */
export function useVideoCachingActive(): boolean {
  const media = useProjectStore(s => s.current?.media);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const caching = useSourceCachesValue(caches => (media ?? []).some(m => m.kind === "video" && caches.get(m.id)?.state === "caching"));
  return !paused && caching;
}

export function useTranscriptionStatus(): {
  active: boolean;
  queued: boolean;
  hold?: string;
  progress?: number;
  percent?: string;
  detail?: string;
} {
  const tasks = useProjectStore(s => s.current?.tasks);
  const media = useProjectStore(s => s.current?.media);
  return useMemo(() => {
    const running = (tasks ?? []).filter(isRunningTranscriptionTask);
    if (!running.length) return { active: false, queued: false };
    const mediaById = new Map((media ?? []).map(m => [m.id, m]));
    const activeTasks = running.filter(t => t.progress && t.progress.stage !== "queued");
    const named = activeTasks.length ? activeTasks : running;
    const detail = named.length === 1
      ? (named[0]!.context.mediaId ? mediaById.get(named[0]!.context.mediaId)?.name : undefined)
      : plural(running.length, "file");
    const held = running.find(t => t.progress?.blockedBy);
    if (held && running.every(t => t.progress?.blockedBy || t.progress?.stage === "queued" || t.state === "queued")) {
      return { active: true, queued: false, hold: transcriptionHold(held.progress), detail };
    }
    if (running.every(t => t.state === "queued" || t.progress?.stage === "queued")) return { active: true, queued: true, detail };
    if (!activeTasks.length) return { active: true, queued: false, detail };
    let total = 0;
    let done = 0;
    for (const task of running) {
      const weight = (task.context.mediaId && mediaById.get(task.context.mediaId)?.duration) || 1;
      total += weight;
      const fraction = task.progress && task.progress.stage !== "queued" ? task.progress.fraction : 0;
      done += weight * fraction;
    }
    const progress = total > 0 ? Math.min(1, done / total) : undefined;
    const percent = progress != null ? transcriptionProgressLabel({ stage: "transcribing", fraction: progress }) : undefined;
    return { active: true, queued: false, progress, percent, detail };
  }, [tasks, media]);
}

export type ActivityState = "running" | "queued" | "held" | "paused";

export interface BackgroundActivityItem {
  id: string;
  kind: "transfer" | "export" | "caching" | "transcribing" | "importing";
  label: string;
  detail?: string;
  tooltip?: string;
  statusText: string;
  progress?: number;
  state: ActivityState;
  pillLabel: string;
  pillPercent?: string;
  target: "media" | "export";
}

function hasVisiblePercent(progress: number | undefined, percent: string | undefined): percent is string {
  return progress != null && progress > 0 && percent != null && percent !== "0%";
}

function transferActivity(send: FileSend): BackgroundActivityItem {
  const computer = cachedComputer(send.source ?? send.destination).name;
  const { phase, barValue, statusParts } = sendStatus(send, computer);
  const verb = send.source ? "Receiving" : "Sending";
  const file = send.files > 1 ? `file ${send.file} of ${send.files}` : send.name;
  const tooltip = [`${verb} ${file} ${send.source ? "from" : "to"} ${computer}`, ...statusParts].join(" · ");
  const detail = send.files > 1 ? `${send.file} of ${send.files} · ${computer}` : computer;
  const progress = send.total > 0 && barValue != null ? Math.min(barValue, .99) : undefined;
  const percent = progress == null ? undefined : pct(progress);
  const moving = hasVisiblePercent(progress, percent);
  const state: ActivityState = send.state === "paused" ? "paused"
    : send.state === "waiting" || phase === "stalled" ? "held" : "running";
  const pillLabel = send.state === "paused" ? "Paused"
    : send.state === "waiting" || phase === "stalled" ? "Waiting"
    : phase === "checking" ? "Checking"
    : phase === "connecting" ? "Connecting"
    : phase === "finishing" ? "Saving"
    : phase === "downloading" ? "Downloading" : verb;
  const statusText = state === "paused" ? (percent ? `Paused · ${percent}` : "Paused")
    : state === "held" ? (percent ? `Waiting · ${percent}` : "Waiting")
    : moving ? percent
    : phase === "checking" ? "Checking…"
    : phase === "connecting" ? "Connecting…"
    : phase === "finishing" ? "Saving…"
    : phase === "downloading" ? "Downloading…"
    : percent ?? "Starting…";
  return {
    id: `transfer:${send.id}`,
    kind: "transfer",
    label: verb,
    detail,
    tooltip,
    statusText,
    progress,
    state,
    pillLabel,
    pillPercent: state === "running" && moving ? percent : undefined,
    target: "media",
  };
}

/** All active, queued, held and paused background jobs shown in the header's activity pill. */
export function useBackgroundActivity(importing: number): {
  items: BackgroundActivityItem[];
  description?: string;
} {
  const { sends } = useProjectTransfers();
  const job = useExportStatus();
  const caching = useVideoCaching();
  const transcribing = useTranscriptionStatus();

  const activeSends = sends.filter(s => s.state !== "failed");
  activeSends.sort((a, b) => Number(b.state === "sending") - Number(a.state === "sending"));
  const hasTransfer = activeSends.length > 0;

  const items: BackgroundActivityItem[] = activeSends.map(transferActivity);

  if (job.running) {
    const percent = job.progress == null ? undefined : pct(job.progress);
    const moving = hasVisiblePercent(job.progress, percent);
    const phaseLabel = job.phase === "saving" ? "Saving" : job.phase === "finishing" ? "Finishing" : "Exporting";
    items.push({
      id: "export",
      kind: "export",
      label: "Exporting",
      detail: job.fileName,
      tooltip: job.description,
      statusText: moving ? percent : `${phaseLabel === "Exporting" ? "Starting" : phaseLabel}…`,
      progress: job.progress,
      state: "running",
      pillLabel: moving ? "Exporting" : phaseLabel,
      pillPercent: moving ? percent : undefined,
      target: "export",
    });
  }

  if (caching.active) {
    const moving = hasVisiblePercent(caching.progress, caching.percent);
    items.push({
      id: "caching",
      kind: "caching",
      label: "Caching",
      detail: caching.detail,
      statusText: caching.percent ?? "Starting…",
      progress: caching.progress,
      state: "running",
      pillLabel: moving ? "Caching" : "Preparing",
      pillPercent: moving ? caching.percent : undefined,
      target: "media",
    });
  } else if (caching.queued) {
    items.push({
      id: "caching",
      kind: "caching",
      label: "Caching",
      detail: caching.pendingDetail ?? caching.detail,
      statusText: "Queued",
      state: "queued",
      pillLabel: "Caching",
      target: "media",
    });
  }

  if (!caching.paused && transcribing.active) {
    if (transcribing.hold) {
      items.push({
        id: "transcribing",
        kind: "transcribing",
        label: "Transcribing",
        detail: transcribing.detail,
        statusText: transcribing.hold,
        state: "held",
        pillLabel: "Waiting",
        target: "media",
      });
    } else if (transcribing.queued) {
      items.push({
        id: "transcribing",
        kind: "transcribing",
        label: "Transcribing",
        detail: transcribing.detail,
        statusText: "Queued",
        state: "queued",
        pillLabel: "Transcribing",
        target: "media",
      });
    } else {
      const moving = hasVisiblePercent(transcribing.progress, transcribing.percent);
      items.push({
        id: "transcribing",
        kind: "transcribing",
        label: "Transcribing",
        detail: transcribing.detail,
        statusText: transcribing.percent ?? "Starting…",
        progress: transcribing.progress,
        state: "running",
        pillLabel: "Transcribing",
        pillPercent: moving ? transcribing.percent : undefined,
        target: "media",
      });
    }
  }

  if (!hasTransfer && importing > 0 && !caching.paused) {
    const label = `Adding ${plural(importing, "file")}`;
    items.push({
      id: "importing",
      kind: "importing",
      label,
      statusText: "Starting…",
      state: "running",
      pillLabel: label,
      target: "media",
    });
  }

  if (caching.paused) {
    if (caching.hasPending) {
      items.push({
        id: "caching-paused",
        kind: "caching",
        label: "Caching",
        detail: caching.pendingDetail,
        statusText: "Paused",
        state: "paused",
        pillLabel: "Paused",
        target: "media",
      });
    }
    if (transcribing.active) {
      items.push({
        id: "transcribing-paused",
        kind: "transcribing",
        label: "Transcribing",
        detail: transcribing.detail,
        statusText: "Paused",
        state: "paused",
        pillLabel: "Paused",
        target: "media",
      });
    }
    if (!hasTransfer && importing > 0) {
      items.push({
        id: "importing-paused",
        kind: "importing",
        label: `Adding ${plural(importing, "file")}`,
        statusText: "Paused",
        state: "paused",
        pillLabel: "Paused",
        target: "media",
      });
    }
  }

  const description = items.length ? items.map(item => {
    if (item.kind === "transfer" && item.tooltip) return item.tooltip;
    if (item.kind === "export" && item.tooltip) return item.tooltip;
    if (item.kind === "transcribing" && item.state === "held") return item.statusText;
    if (item.kind === "importing" && item.state === "running") return item.label;
    return `${item.label} ${item.statusText}`.trim();
  }).join(". ") : undefined;

  return { items, description };
}

/**
 * Media stays a compact icon button in the header and carries the amber mark when a file or transfer needs attention.
 * Active job progress lives in the header's BackgroundActivityButton so the icon row stays anchored in place.
 */
export function MediaButton({ importProblem, onOpen }: {
  importProblem?: string;
  onOpen(): void;
}) {
  const { sends } = useProjectTransfers();
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const warning = useMediaWarning(importProblem) ?? (sends.some(s => s.state === "failed") ? "Transfer failed" : undefined);
  const description = [warning, paused ? "Media processing is paused" : undefined].filter(Boolean).join(". ") || undefined;
  const hoverParts = [warning, paused ? "Paused" : undefined].filter(Boolean);
  const title = hoverParts.length ? `Media · ${hoverParts.join(". ")}` : "Media";
  return <button type="button" data-media-toggle="" className={`btn-icon simple-media${warning ? " needs-you" : ""}`}
    aria-label="Media" aria-haspopup="dialog" aria-description={description} title={title} onClick={e => { blurOnPointerClick(e); onOpen(); }}>
    <Icon name="film" size={16} />
  </button>;
}

/**
 * Keep the same action in the workspace's More menu while there is work to pause, or while it is paused. The row says
 * what it pauses: the chat's own Pause holds editing, and this one sits at the top of ⋯.
 */
export function CachingMenuItem({ close }: { close(): void }) {
  const processing = useMediaProcessing();

  if (!processing.available) return null;
  return <MenuItem disabled={processing.busy} onClick={async () => {
    if (await processing.toggle()) close();
  }}>
    <Icon name={processing.icon} />{processing.error || processing.description}
  </MenuItem>;
}
