import { Icon } from "../../components/ui/primitives";
import { blurOnPointerClick } from "../../lib/hotkeys";

/**
 * Asked to render the video, Scarlet points the editor to Export instead (`export_manage` `open_export`): the file is
 * theirs to name and place in Export's Save dialog, which shows it in its folder when it's done. This pill ends that
 * reply and opens Export, in the same quiet shape as the edits jump pill beside it.
 */
export function OpenExportPill({ onClick }: { onClick(): void }) {
  return <button
    type="button"
    className="reply-jump-pill reply-export-pill"
    title="Render the video and save it where you choose"
    data-log-control="reply-open-export"
    onClick={e => {
      e.stopPropagation();
      blurOnPointerClick(e);
      onClick();
    }}>
    <Icon name="export" size={11} />
    <span>Open Export</span>
  </button>;
}
