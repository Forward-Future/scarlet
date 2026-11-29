import { useMemo } from "react";
import { cachedShare } from "@scarlet/shared";
import { plural } from "../../lib/format";
import { isRunningTranscriptionTask, mediaProblems, mediaWarningLabel, transcriptionProgressLabel } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { MenuItem } from "../shell/WorkspaceNavigation";
import { Icon } from "../ui/primitives";
import { cachePercent, useSourceCaches } from "./sourceCaches";
import { useMediaProcessing } from "./useMediaProcessing";

/**
 * What's wrong with the project's media, in a few words, or nothing. A file Scarlet couldn't read or a transcription
 * that stopped is explained only in Media, so the menu and its Media row are marked until it's dealt with.
 * A transcription the pause stopped isn't one: it starts again on resume. A file that failed to import never became
 * the project's, so only Media's list of imports says why: `importFailed` marks them the same way.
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
 * whether the project is paused. It is about the videos only: the edit's own playback cache isn't counted. The More
 * menu's button and Media row read it for progress and status, and the menu uses it to show when there is work to pause.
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

/** Shared summary for the More button and its Media row: active work, progress, and anything needing the editor. */
export function useMediaSummary(importing: number, importFailed = false) {
  const warning = useMediaWarning(importFailed);
  const caching = useVideoCaching();
  const transcribing = useTranscriptionStatus();
  const adding = importing > 0 ? `Adding ${plural(importing, "file")}` : undefined;
  const showTranscription = !caching.paused && transcribing.active;
  const transcription = showTranscription ? "Transcription in progress" : undefined;
  const transcriptionValue = !showTranscription ? undefined
    : transcribing.queued ? "Queued"
    : transcribing.percent ? `Transcribing ${transcribing.percent}` : "Transcribing";
  const status = caching.paused ? "Paused" : adding ?? caching.label ?? transcriptionValue;
  const description = [warning, adding ?? caching.label ?? caching.headline, transcription].filter(Boolean).join(". ") || undefined;
  return { warning, caching, transcribing, adding, status, description, active: caching.active, progress: caching.progress };
}

/** The More menu's Media row opens the library and shows active processing or warnings. */
export function MediaMenuItem({ importing, importFailed, onOpen, close }: {
  importing: number;
  importFailed?: boolean;
  onOpen(): void;
  close(): void;
}) {
  const { warning, status, description } = useMediaSummary(importing, importFailed);
  return <MenuItem onClick={() => { close(); onOpen(); }} title={description} description={description}
    className={warning ? "needs-you" : undefined}>
    <Icon name="film" />Media
    {status && <span className="menu-value">{status}</span>}
    {warning && <span className="menu-dot" role="img" aria-label={warning} />}
  </MenuItem>;
}

/**
 * Keep the same action in the workspace's More menu while there is work to pause, or while it is paused. The row says
 * what it pauses: the chat's own Pause holds editing, and this one sits directly under Media.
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
