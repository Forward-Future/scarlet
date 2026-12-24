import { fullRenderContext } from "@scarlet/shared";
import { exportCounting, exportJobKey, PICTURE_DONE, useExports, videoExports } from "../../lib/exportJobs";
import { fileBaseName, pct, remainingTimeLabel } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import { MenuItem } from "../shell/WorkspaceNavigation";
import { Icon } from "../ui/primitives";

/**
 * Mark the More menu and its Export row while a retry needs approval or a failure is still unseen.
 */
export function useExportWarning(): string | undefined {
  const projectId = useProjectStore(s => s.current?.id);
  return useExports(s => {
    const job = projectId ? s.jobs[exportJobKey(projectId)] : undefined;
    if (job?.phase === "interrupted" && job.resume) return "Export interrupted";
    return job?.phase === "failed" && !job.seen ? "The export didn’t finish" : undefined;
  });
}

/** What the editor sees on Export while the video is ready for it and this version hasn't been exported. */
const NOT_EXPORTED = "Not exported since your last edit";

/**
 * What the project's export is doing when the editor closes the export sheet. `busy` is any export under way, also
 * while its file is being chosen.
 */
export function useExportStatus(): {
  status?: string;
  description?: string;
  file?: string;
  fileName?: string;
  running?: boolean;
  busy?: boolean;
  progress?: number;
  phase?: "waiting" | "rendering" | "finishing" | "saving";
} {
  const projectId = useProjectStore(s => s.current?.id);
  const context = useProjectStore(s => s.current && fullRenderContext(s.current.project));
  const job = useExports(s => projectId ? s.jobs[exportJobKey(projectId)] : undefined);
  // A percent only while it moves, as in the sheet.
  if (job && "cancel" in job) {
    if (job.phase === "choosing") return { busy: true };
    if (job.phase === "interrupted") return { busy: true, status: job.resume ? "Interrupted" : "Waiting to reconnect" };
    const progress = exportCounting(job) ? job.progress : undefined;
    const status = progress === undefined ? "Exporting" : `Exporting ${pct(progress)}`;
    const remaining = progress !== undefined && job.remainingSeconds !== undefined ? remainingTimeLabel(job.remainingSeconds) : "";
    const rounded = Math.round(job.progress * 100);
    const phase = job.phase === "saving" ? "saving"
      : job.waiting || rounded <= 0 ? "waiting"
      : rounded >= PICTURE_DONE ? "finishing" : "rendering";
    return { status, description: remaining ? `${status} · ${remaining}` : status, fileName: job.file.name, running: true, busy: true, progress, phase };
  }
  const video = videoExports(job).find(file => file.context === context && !file.part);
  return video ? { status: "Exported", file: fileBaseName(video.path) } : {};
}

/**
 * The More menu's Export row. While the video exports, it names how far the export has got; once exported it says
 * Exported (with the filename on hover); an export that stopped puts the amber dot on it until the Export sheet has
 * shown why. `ready`: the video has edits and nothing waits on the editor or on Scarlet.
 */
export function ExportMenuItem({ onOpen, close, ready = false }: { onOpen(): void; close(): void; ready?: boolean }) {
  const { status, description: runningDescription, file, running, busy } = useExportStatus();
  const warning = useExportWarning();
  const unexported = ready && !warning && !busy && !file;
  const description = warning ?? (running ? runningDescription ?? status : file ? `${status} · ${file}` : unexported ? NOT_EXPORTED : status);
  return <MenuItem onClick={() => { close(); onOpen(); }} title={description} description={description}
    className={warning ? "needs-you" : unexported ? "ready" : undefined}>
    <Icon name="export" />Export
    {status && <span className="menu-value">{status}</span>}
    {warning && <span className="menu-dot" role="img" aria-label={warning} />}
  </MenuItem>;
}
