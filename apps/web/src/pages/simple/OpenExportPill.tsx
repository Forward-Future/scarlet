import type { YouTubeDraft } from "@scarlet/shared";
import type { TimeRange } from "@scarlet/timeline";
import { Icon } from "../../components/ui/primitives";
import { compactClockRange, playbackClock } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";

/**
 * Asked to render the video, Scarlet points the editor to Export instead (`export_manage` `open_export`): the file is
 * theirs to name and place in Export's Save dialog, which shows it in its folder when it's done. This pill ends that
 * reply and opens Export (pre-filled with the requested range when given), in the same quiet shape as the edits jump
 * pill beside it. Asked to put the video on YouTube, Scarlet prepares the upload instead (`youtube_prepare`): the pill
 * reads Review YouTube upload and opens Export's YouTube tab with it filled in, and only the editor publishes it.
 */
export function OpenExportPill({ range, youtube, onClick }: { range?: TimeRange; youtube?: YouTubeDraft; onClick(): void }) {
  const label = youtube ? "Review YouTube upload" : range ? `Open Export · ${compactClockRange(range.start, range.end)}` : "Open Export";
  const title = youtube
    ? "Check the title and description Scarlet wrote, then publish from Export"
    : range
    ? `Open Export with ${playbackClock(range.start)} – ${playbackClock(range.end)} pre-filled`
    : "Render the video and save it where you choose";
  return <button
    type="button"
    className="reply-jump-pill reply-export-pill"
    title={title}
    data-log-control="reply-open-export"
    onClick={e => {
      e.stopPropagation();
      blurOnPointerClick(e);
      onClick();
    }}>
    <Icon name="export" size={11} />
    <span>{label}</span>
  </button>;
}
