import { useState } from "react";
import { useStore } from "zustand";
import { activeDevice, errorMessage } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import type { ExportDownload } from "../../lib/exportDownload";
import { fileBaseName, fmtBytes, pct } from "../../lib/format";
import { useUiStore, type ExportNotice } from "../../stores/ui";
import { ConnectedDot } from "../ui/ComputerIcon";
import { Icon } from "../ui/primitives";

type Props = Pick<ExportNotice, "path" | "device" | "download"> & {
  earlier?: boolean;
  noticeLabel?: string;
};

function localFolder(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts.at(-2) : undefined;
}

/** A reveal button always sits beside the name and folder of the file it opens. */
function FileRow({ path, device, earlier, noticeLabel, copy, transfer }: Props & {
  copy?: boolean;
  transfer?: ReturnType<ExportDownload["getState"]>;
}) {
  const connected = useUiStore(s => s.wsStatus === "open");
  const [revealError, setRevealError] = useState("");
  const reveal = async () => {
    setRevealError("");
    try { await desktop.revealPath(path); }
    catch (error) { setRevealError(errorMessage(error)); }
  };
  const action = noticeLabel ? "export-notice-action" : "btn-quiet shrink-0 py-1 px-2 text-[12px]";
  const progress = transfer?.progress;
  const error = transfer?.error || revealError;
  const folder = localFolder(path);
  const location = device
    ? noticeLabel ? device : `${device} · Scarlet Exports`
    : [(copy || activeDevice) && "This device", folder].filter(Boolean).join(" · ");
  const total = progress?.total;
  const bytes = progress && (total
    ? `${fmtBytes(progress.bytes)} of ${fmtBytes(total)}`
    : progress.bytes ? fmtBytes(progress.bytes) : "");
  const meter = progress && <div className="activity-progress-track flex items-center gap-2 text-xs tnum">
    {noticeLabel && <span>Copying to this device</span>}
    <progress className="activity-progress min-w-0 flex-1" aria-label="Getting file" max={total || 1}
      value={total ? progress.bytes : undefined} title={bytes} />
    {total ? <span>{pct(progress.bytes / total)}<span className="export-copy-bytes"> · {bytes}</span></span>
      : bytes ? <span>{bytes}</span> : !noticeLabel && <span>Getting file…</span>}
  </div>;

  const choosing = noticeLabel ? "Choosing…" : "Choosing folder…";
  return <div className="min-w-0 flex-1 @container">
    <div className="flex min-w-0 items-center gap-2">
      <div role="status" className="flex min-w-0 flex-1 items-center gap-2">
        {noticeLabel ? <span className="inline-flex shrink-0 items-center gap-2 font-medium">
          <span className="export-notice-badge" aria-hidden><Icon name="check" size={12} /></span>
          {noticeLabel}
        </span> : !earlier && <span className="shrink-0 text-ok"><Icon name="check" /></span>}
        {noticeLabel && path && <span className="export-notice-meta shrink-0" aria-hidden>·</span>}
        <div className={noticeLabel ? "min-w-0" : "min-w-0 flex-1"}>
          <div className={noticeLabel ? "export-notice-meta truncate" : "truncate"} title={path} data-log-private>{fileBaseName(path)}</div>
          {!noticeLabel && location && <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted">
            <span className="truncate" title={location} data-log-private>{location}</span>
            {device && connected && <ConnectedDot />}
          </div>}
        </div>
        {noticeLabel && location && <span className="export-notice-meta shrink-0" aria-hidden>·</span>}
        {noticeLabel && location && <span className="export-notice-meta inline-flex min-w-0 max-w-[32%] items-center gap-1.5">
          <span className="truncate" title={location} data-log-private>{location}</span>
          {device && connected && <ConnectedDot />}
        </span>}
        {earlier && <span className="shrink-0 text-xs text-muted">Earlier version</span>}
      </div>
      {noticeLabel && transfer && <div className="export-notice-progress">{meter}</div>}
      {transfer ? transfer.cancel ? (
        <button type="button" className={action} onClick={transfer.cancel} title="Stop getting this copy">Cancel copy</button>
      ) : (
        <button type="button" className={action} disabled={transfer.busy} data-log-control="get-export"
          title="Save a copy on this device" onClick={transfer.getFile}>
          {transfer.busy ? choosing : transfer.localPath ? "Get another copy" : "Get file"}
        </button>
      ) : !device && path && (
        <button type="button" className={action} data-log-control="reveal-export" title="Show this file on this device" onClick={reveal}>
          Show in folder
        </button>
      )}
    </div>
    {!noticeLabel && meter}
    {error && <div role="alert" className="export-notice-error mt-1 text-xs" data-log-private>{error}</div>}
  </div>;
}

function LinkedFile({ download, ...props }: Props & { download: ExportDownload }) {
  const transfer = useStore(download);
  const { localPath } = transfer;
  if (props.noticeLabel && localPath && !transfer.busy && !transfer.error) {
    return <FileRow key={localPath} path={localPath} earlier={props.earlier} noticeLabel="Copy saved" copy />;
  }
  return <>
    <FileRow {...props} transfer={transfer} />
    {localPath && !props.noticeLabel && <div className="mt-2 border-t border-line pt-2">
      <FileRow key={localPath} path={localPath} earlier={props.earlier} copy />
    </div>}
  </>;
}

export function ExportedFile(props: Props) {
  return props.download ? <LinkedFile {...props} download={props.download} /> : <FileRow {...props} />;
}
