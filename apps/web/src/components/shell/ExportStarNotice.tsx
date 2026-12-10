import { useEffect, useState } from "react";
import { fullRenderContext } from "@scarlet/shared";
import { desktop } from "../../lib/desktop";
import { useProjectStore } from "../../stores/project";
import { useUiStore, type ExportNotice } from "../../stores/ui";
import { ExportedFile } from "../review/ExportedFile";
import { Icon } from "../ui/primitives";

function exportLabel(format?: ExportNotice["format"]) {
  if (format === "folder") return "Exported for Resolve, Final Cut or Premiere";
  if (format === "srt" || format === "vtt") return "Captions exported";
  if (format === "otio") return "Exported";
  return "Video exported";
}

export function ExportStarNotice() {
  const notice = useUiStore(s => s.exportNotice);
  const earlier = useProjectStore(s => !!notice?.context && !!s.current && s.current.id === notice.projectId
    && fullRenderContext(s.current.project) !== notice.context);
  const starVisible = useUiStore(s => s.exportStarNotice === "visible");
  const dismissNotice = useUiStore(s => s.dismissExportNotice);
  const dismissStar = useUiStore(s => s.dismissExportStar);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    setActionError("");
  }, [notice?.path, starVisible]);

  function dismiss() {
    setActionError("");
    dismissNotice();
    if (starVisible) dismissStar();
  }

  async function openRepository() {
    setActionError("");
    try {
      await desktop.openUrl("https://github.com/Forward-Future/scarlet");
      dismiss();
    } catch {
      setActionError("Couldn’t open GitHub. Try again.");
    }
  }

  if (!notice && !starVisible) return null;
  return <aside aria-label="Export complete" className="export-notice">
    <ExportedFile key={notice?.path} path={notice?.path ?? ""} device={notice?.device} download={notice?.download}
      earlier={earlier} noticeLabel={exportLabel(notice?.format)} />
    {actionError && <span className="export-notice-error" role="alert" data-log-private>{actionError}</span>}
    {starVisible && <button type="button" className="export-notice-secondary" onClick={openRepository}><Icon name="star" /> Star on GitHub</button>}
    <button
      type="button"
      className="export-notice-dismiss"
      aria-label={starVisible ? "Dismiss GitHub invitation" : "Dismiss export notice"}
      title="Dismiss"
      onClick={dismiss}
    >
      <Icon name="x" />
    </button>
  </aside>;
}
