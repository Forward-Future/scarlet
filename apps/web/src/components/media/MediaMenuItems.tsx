import { useMemo } from "react";
import { cachedShare, type FileSend } from "@scarlet/shared";
import { pct, plural } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask, mediaProblems, mediaWarningLabel, transcriptionProgressLabel } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { useExportStatus } from "../review/ExportMenuItem";
import { MenuItem } from "../shell/WorkspaceNavigation";
import { Icon, type IconName } from "../ui/primitives";
import { ProgressLine } from "../ui/ProgressLine";
import { cachePercent, useSourceCaches, useSourceCachesValue } from "./sourceCaches";
import { sendStatus } from "./SendProgress";
import { useProjectTransfers } from "./useProjectTransfers";
import { useMediaProcessing } from "./useMediaProcessing";

/**
 * What's wrong with the project's media, in a few words, or nothing. A file Scarlet couldn't read or a transcription
 * that stopped is explained only in Media, so the Media button is marked until it's dealt with.
 * A transcription the pause stopped isn't one: it starts again on resume. A file that failed to import never became
 * the project's, so only Media's list of imports says why: `importFailed` marks it the same way.
 */
export function useMediaWarning(importFailed = false): string | undefined {
  const media = useProjectStore(s => s.current?.media);
  const tasks = useProjectStore(s => s.current?.tasks);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  return useMemo(() => mediaWarningLabel(mediaProblems(tasks ?? [], media ?? [], paused)) ?? (importFailed ? "Some files need attention" : undefined),
    [tasks, media, paused, importFailed]);
}

/**
 * What the project's videos are doing with their playback caches: caching and how far, or waiting their turn, and
 * whether the project is paused. It is about the videos only: the edit's own playback cache isn't counted. The header's
 * Media button reads it for progress and status, and the More menu uses it to show when there is work to pause.
 * How far is counted across the videos being cached by their length, so the figure only goes up as one video
 * finishes and the next starts.
 */
export function useVideoCaching() {
  const media = useProjectStore(s => s.current?.media) ?? [];
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const { caches } = useSourceCaches();
  const listed = media.filter(m => m.kind === "video" && caches.has(m.id)).map(m => ({ media: m, seconds: m.duration ?? 0, cache: caches.get(m.id)! }));
  const videos = listed.map(v => v.cache);
  const caching = videos.filter(c => c.state === "caching");
  const waiting = videos.filter(c => c.queued);
  const ready = videos.filter(c => c.state === "ready").length;
  const active = !paused && caching.length > 0;
  // Counted as the project list counts it, so the two say the same: a video that failed or isn't to be cached isn't in
  // it. There is no figure until the engine has one for a video under way, or a video is already cached.
  const progress = active && (ready > 0 || caching.some(c => c.progress != null)) ? cachedShare(listed) : undefined;
  // It reads as a video's own row in Media does, so it says 100% only once every video is cached.
  const percent = progress != null ? cachePercent({ progress }) : undefined;
  return {
    paused, active, progress, percent, canPause: !paused && (active || waiting.length > 0),
    /** In a word or two while videos cache: "Caching 30%", or "Caching" until the engine has a figure. */
    label: !active ? undefined : percent ? `Caching ${percent}` : "Caching",
    headline: paused ? "Media processing is paused"
      : !videos.length ? undefined
      : active && videos.length === 1 ? "Caching for playback"
      : ready === videos.length ? (videos.length === 1 ? "Video cached for playback" : `All ${videos.length} videos cached for playback`)
      : `${ready} of ${plural(videos.length, "video")} cached`,
  };
}

/**
 * Whether the project's videos are caching now, as `useVideoCaching().active` says it, for a view that needs only
 * that: it isn't drawn again as the figure moves.
 */
export function useVideoCachingActive(): boolean {
  const media = useProjectStore(s => s.current?.media);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const caching = useSourceCachesValue(caches => (media ?? []).some(m => m.kind === "video" && caches.get(m.id)?.state === "caching"));
  return !paused && caching;
}

export function useTranscriptionStatus(): { active: boolean; queued: boolean; progress?: number; percent?: string } {
  const tasks = useProjectStore(s => s.current?.tasks);
  const media = useProjectStore(s => s.current?.media);
  return useMemo(() => {
    const running = (tasks ?? []).filter(isRunningTranscriptionTask);
    if (!running.length) return { active: false, queued: false };
    if (running.every(t => t.progress?.stage === "queued")) return { active: true, queued: true };
    if (!running.some(t => t.progress && t.progress.stage !== "queued")) return { active: true, queued: false };
    const durations = new Map((media ?? []).map(m => [m.id, m.duration || 1]));
    let total = 0;
    let done = 0;
    for (const task of running) {
      const weight = (task.context.mediaId && durations.get(task.context.mediaId)) || 1;
      total += weight;
      const fraction = task.progress && task.progress.stage !== "queued" ? task.progress.fraction : 0;
      done += weight * fraction;
    }
    const progress = total > 0 ? Math.min(1, done / total) : undefined;
    const percent = progress != null ? transcriptionProgressLabel({ stage: "transcribing", fraction: progress }) : undefined;
    return { active: true, queued: false, progress, percent };
  }, [tasks, media]);
}

interface MediaActivity {
  icon: IconName;
  label: string;
  percent?: string;
  progress?: number;
  held?: boolean;
}

function transferActivity(send: FileSend) {
  const computer = cachedComputer(send.source ?? send.destination).name;
  const { phase, barValue, statusParts } = sendStatus(send, computer);
  const verb = send.source ? "Receiving" : "Sending";
  const label = send.state === "paused" ? "Paused"
    : send.state === "waiting" || phase === "stalled" ? "Waiting"
    : phase === "checking" ? "Checking"
    : phase === "connecting" ? "Connecting"
    : phase === "finishing" ? "Saving"
    : phase === "downloading" ? "Downloading" : verb;
  const progress = send.total > 0 && barValue != null ? Math.min(barValue, .99) : undefined;
  const file = send.files > 1 ? `file ${send.file} of ${send.files}` : send.name;
  const detail = [`${verb} ${file} ${send.source ? "from" : "to"} ${computer}`, ...statusParts].join(" · ");
  const icon: IconName = send.state === "paused" ? "pause" : send.state === "waiting" || phase === "stalled" ? "clock"
    : send.source ? "down" : "upload";
  return { label, icon, progress, percent: progress == null ? undefined : pct(progress), detail,
    held: send.state !== "sending" || phase === "stalled" };
}

/** Playback sections report in the player. Longer renders stay visible even with the export sheet closed. */
function useRenderActivity() {
  const job = useExportStatus();
  const renders = useProjectStore(s => s.current?.renders);
  const head = useProjectStore(s => s.current?.project.head);
  const render = useMemo(() => renders?.find(r => r.state === "running" && r.version === head &&
    (r.kind === "full" || r.kind === "preview" || r.kind === "export")), [renders, head]);
  if (job.running) return { label: "Exporting", icon: "export" as const, progress: job.progress,
    percent: job.progress == null ? undefined : pct(job.progress), detail: job.description };
  if (!render) return;
  const progress = render.progress > 0 ? Math.min(render.progress, .99) : undefined;
  const percent = progress == null ? undefined : pct(progress);
  return { label: "Rendering", icon: "monitor" as const, progress, percent, detail: percent ? `Rendering ${percent}` : "Rendering" };
}

/** Shared summary for the header's Media button: active work, progress, and anything needing the editor. */
export function useMediaSummary(importing: number, importFailed = false) {
  const { sends } = useProjectTransfers();
  const send = sends.find(s => s.state === "sending") ?? sends.find(s => s.state !== "failed");
  const transfer = send && transferActivity(send);
  const rendering = useRenderActivity();
  const warning = useMediaWarning(importFailed) ?? (sends.some(s => s.state === "failed") ? "Transfer failed" : undefined);
  const caching = useVideoCaching();
  const transcribing = useTranscriptionStatus();
  const adding = importing > 0 ? `Adding ${plural(importing, "file")}` : undefined;
  const showTranscription = !caching.paused && transcribing.active;
  const transcription = showTranscription ? "Transcription in progress" : undefined;
  const transcriptionValue = !showTranscription ? undefined
    : transcribing.queued ? "Queued"
    : transcribing.percent ? `Transcribing ${transcribing.percent}` : "Transcribing";
  const activities: MediaActivity[] = [];
  if (transfer) activities.push(transfer);
  if (rendering) activities.push(rendering);
  if (caching.active) activities.push({ label: "Caching", icon: "stack", percent: caching.percent, progress: caching.progress });
  if (!transfer && adding && !caching.paused) activities.push({ label: adding, icon: "plus" });
  const details = [warning, transfer?.detail, rendering?.detail];
  const description = [
    ...details,
    caching.paused ? "Media processing is paused" : undefined,
    !caching.paused ? adding : undefined,
    caching.label,
    transcription,
  ].filter(Boolean).join(". ") || undefined;
  const hoverParts = [
    ...details,
    caching.paused ? "Paused" : undefined,
    !caching.paused ? adding : undefined,
    caching.label,
    transcriptionValue,
  ].filter(Boolean) as string[];
  const title = hoverParts.length ? `Media · ${hoverParts.join(". ")}` : "Media";
  return { warning, description, title, activities: activities.slice(0, 2) };
}

/**
 * Media stays one button as work starts and finishes. Progress ticks stay local to the header.
 */
export function MediaButton({ importing, importFailed, onOpen }: {
  importing: number;
  importFailed?: boolean;
  onOpen(): void;
}) {
  const { warning, description, title, activities } = useMediaSummary(importing, importFailed);
  return <button type="button" data-media-toggle="" className={`btn-icon simple-media${activities.length ? " is-busy" : ""}${warning ? " needs-you" : ""}`}
    aria-label="Media" aria-haspopup="dialog" aria-description={description} title={title} onClick={e => { blurOnPointerClick(e); onOpen(); }}>
    <Icon name="film" size={14} />
    {activities.length > 0 && <span className="media-activities" aria-hidden="true">
      {activities.map(({ label, icon, percent, progress, held }) => <span className="media-activity" key={label}>
        <Icon name={icon} size={12} />
        <span className="media-activity-label">{label}</span>
        {percent && <span className="media-activity-percent">{percent}</span>}
        {!held && <ProgressLine progress={progress} />}
      </span>)}
    </span>}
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
