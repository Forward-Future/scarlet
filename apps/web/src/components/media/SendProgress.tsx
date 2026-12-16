import { useState } from "react";
import type { FileSend, FileSendItem, FileSendPhase, FileSendRoute } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { fmtBytes, fmtRate, pct, plural, remainingTimeLabel } from "../../lib/format";
import { cachedComputer, changeFileSend } from "../../lib/linkedDevices";
import { ReportLink } from "../shell/ReportLink";
import { SlowProgressReport } from "../shell/SlowProgressReport";
import { ActivityProgress, DotList, Icon, InlineError } from "../ui/primitives";

const COLLAPSE_LIMIT = 5;

function routeInfo(route?: FileSendRoute, relay?: string) {
  if (route === "local") return { label: "Local network", tip: "Direct connection on your local network", relay: false };
  if (route === "direct") return { label: "Direct", tip: "Direct peer-to-peer connection", relay: false };
  if (route === "relay") {
    return {
      label: "Via relay",
      tip: relay
        ? `Relayed through Tailscale (${relay}) — slower than a direct connection`
        : "Relayed through Tailscale — slower than a direct connection",
      relay: true,
    };
  }
  return null;
}

export function effectivePhase(send: FileSend): FileSendPhase | undefined {
  if (send.state !== "sending") return undefined;
  if (send.phase) return send.phase;
  if (!send.total) return "downloading";
  if (send.sent >= send.total) return "finishing";
  return "sending";
}

export function itemMeta(item: FileSendItem, phase: FileSendPhase | undefined, computer: string, receiving = false): string {
  const destination = receiving ? "this device" : computer;
  switch (item.state) {
    case "done":
      if (item.reused) return item.size ? `Already on ${destination} · ${fmtBytes(item.size)}` : `Already on ${destination}`;
      return item.size ? `Added · ${fmtBytes(item.size)}` : "Added";
    case "queued":
      return item.size ? `Queued · ${fmtBytes(item.size)}` : "Queued";
    case "paused":
      if (item.size && item.sent > 0) return `Paused · ${fmtBytes(item.sent)} of ${fmtBytes(item.size)}`;
      return item.size ? `Paused · ${fmtBytes(item.size)}` : "Paused";
    case "waiting":
      if (item.size && item.sent > 0) return `Waiting · ${fmtBytes(item.sent)} of ${fmtBytes(item.size)}`;
      return item.size ? `Waiting · ${fmtBytes(item.size)}` : "Waiting";
    case "finishing":
      return `Saving on ${destination}…`;
    case "downloading":
      return `Downloading on ${destination}…`;
    case "failed":
      return "Failed";
    case "sending":
      if (phase === "checking") return item.size ? `Checking on ${destination}… · ${fmtBytes(item.size)}` : `Checking on ${destination}…`;
      if (phase === "connecting") {
        if (item.size && item.sent > 0) return `Connecting… · ${fmtBytes(item.sent)} of ${fmtBytes(item.size)}`;
        return item.size ? `Connecting… · ${fmtBytes(item.size)}` : "Connecting…";
      }
      if (phase === "stalled") {
        return item.size ? `Waiting on network… · ${fmtBytes(item.sent)} of ${fmtBytes(item.size)}` : "Waiting on network…";
      }
      if (item.size > 0) return `${pct(Math.min(item.sent / item.size, 0.99))} · ${fmtBytes(item.sent)} of ${fmtBytes(item.size)}`;
      return receiving ? "Receiving…" : "Sending…";
  }
}

function itemGlyph(item: FileSendItem, phase: FileSendPhase | undefined) {
  if (item.state === "done") return <span className="file-send-glyph is-done" aria-hidden="true"><Icon name="check" size={11} /></span>;
  if (item.state === "failed") return <span className="file-send-glyph is-failed" aria-hidden="true"><Icon name="x" size={11} /></span>;
  if (item.state === "finishing" || item.state === "downloading" || (item.state === "sending" && (phase === "connecting" || phase === "checking"))) {
    return <span className="file-send-glyph is-spinning animate-spin" aria-hidden="true" />;
  }
  if (item.state === "sending") {
    return <span className={`file-send-glyph ${phase === "stalled" ? "is-warn" : "is-active"}`} aria-hidden="true" />;
  }
  if (item.state === "waiting") return <span className="file-send-glyph is-warn" aria-hidden="true" />;
  if (item.state === "paused") return <span className="file-send-glyph is-paused" aria-hidden="true" />;
  return <span className="file-send-glyph is-queued" aria-hidden="true" />;
}

/** The line under a send's bar, what the connection is, and how full the bar is (undefined while it can't say). */
export function sendStatus(send: FileSend, computer: string) {
  const { state, sent, total, rate } = send;
  const destination = send.remote ? cachedComputer(send.destination).name : (send.source ? "this device" : computer);
  const phase = effectivePhase(send);
  const amount = total ? [pct(Math.min(sent / total, 0.99)), `${fmtBytes(sent)} of ${fmtBytes(total)}`] : [];
  const speed = state === "sending" && phase === "sending" && rate ? fmtRate(rate) : "";
  const eta = speed && rate && total > sent ? remainingTimeLabel((total - sent) / rate) : "";
  const reusedNote = send.reusedFiles ? `${plural(send.reusedFiles, "file")} already ${send.source && !send.remote ? "here" : "there"}` : "";
  const route = state === "sending" ? routeInfo(send.route, send.relay) : null;

  let parts: string[];
  if (state === "paused") {
    parts = ["Paused", ...amount, reusedNote];
  } else if (state === "waiting") {
    parts = [`Waiting for ${computer}`, send.retries ? "retrying…" : "", ...amount, reusedNote];
  } else if (state === "failed") {
    parts = [...amount, reusedNote];
  } else if (phase === "checking") {
    parts = [`Checking on ${destination}…`, ...amount, reusedNote];
  } else if (phase === "connecting") {
    parts = [`Connecting to ${computer}…`, ...amount, reusedNote];
  } else if (phase === "downloading") {
    parts = [`Downloading on ${destination}…`, ...amount, reusedNote];
  } else if (phase === "finishing") {
    parts = sent >= total
      ? [`Saving on ${destination}…`, total ? fmtBytes(total) : "", reusedNote]
      : [`Saving ${send.name} on ${destination}…`, ...amount, reusedNote];
  } else if (phase === "stalled") {
    parts = ["Waiting on network…", ...amount, reusedNote];
  } else {
    parts = [...amount, speed, eta, reusedNote];
  }
  const statusParts = parts.filter(Boolean);

  const indeterminate = state === "sending" && (
    !total
    || phase === "downloading"
    || (phase === "finishing" && sent >= total)
    || ((phase === "connecting" || phase === "checking") && sent === 0)
  );
  const barValue = indeterminate ? undefined : (total ? Math.min(sent / total, 1) : 0);

  return { statusParts, route, barValue, phase };
}

/** Progress and controls for files travelling between linked computers. */
export function SendProgress({ send, detailed = false }: { send: FileSend; detailed?: boolean }) {
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const { state } = send;
  const computer = cachedComputer(send.source ?? send.destination).name;
  const targetComputer = send.remote ? cachedComputer(send.destination).name : computer;
  const receivingHere = !!send.source && !send.remote;
  const change = (method: "PUT" | "DELETE", body?: unknown) => {
    setError("");
    void changeFileSend(method, send.id, body, send.source, ...(send.remote ? [send.destination] : [])).catch(e => setError(errorMessage(e)));
  };

  const { statusParts, route, barValue, phase } = sendStatus(send, computer);
  const verb = send.source ? "Receiving" : "Sending";
  const direction = send.source ? `from ${computer}` : `to ${computer}`;
  const file = send.files === 1 ? send.name : `file ${send.file} of ${send.files}`;
  const heading = state === "failed"
    ? send.files === 1
      ? `Couldn’t ${send.source ? "receive" : "send"} ${send.name}`
      : `Some files weren’t ${send.source ? "received" : "sent"}`
    : detailed ? `${verb} ${file} ${direction}` : `${verb} ${file}${send.files > 1 ? " · " + send.name : ""}`;

  // The combined transfer error prefixes each reason with a file name. Use the reason alone.
  const reason = state === "failed" && send.items?.find(item => item.error)?.error;
  const items = detailed && send.items && send.items.length > 1 ? send.items : undefined;
  const collapsible = !!items && items.length > COLLAPSE_LIMIT;
  const visibleItems = items
    ? (collapsible && !expanded
      ? [items.find(i => i.state !== "done" && i.state !== "queued") ?? items[0]!]
      : items)
    : undefined;
  const doneCount = items ? items.filter(i => i.state === "done").length : 0;
  const queuedCount = items ? items.filter(i => i.state === "queued").length : 0;
  const collapseSummary = [doneCount ? `${doneCount} added` : "", queuedCount ? `${queuedCount} queued` : ""].filter(Boolean).join(", ");

  return <div className="file-send">
    <div className="file-send-head">
      <span title={send.name}>{heading}</span>
      {state === "failed" ? <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: false })}>Retry</button>
        : <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: state !== "paused" })}>{state === "paused" ? "Resume" : "Pause"}</button>}
      <button type="button" className="btn-quiet" onClick={() => change("DELETE")}>{state === "failed" ? "Dismiss" : "Cancel"}</button>
    </div>
    <ActivityProgress label={`${verb} files ${direction}`} value={barValue}>
      <DotList items={[
        ...statusParts.map((part, i) => (
          i === 0 && part.length > 28
            ? <span key={i} className="whitespace-normal [overflow-wrap:anywhere]">{part}</span>
            : part
        )),
        route && <span key="route" className={`file-send-route${route.relay ? " is-relay" : ""}`} title={route.tip}>{route.label}</span>,
      ]} />
    </ActivityProgress>
    {(phase === "sending" || phase === "stalled") && send.sent < send.total && (
      <SlowProgressReport key={send.file} progress={send.sent} />
    )}
    {visibleItems && (
      <div className="file-send-files">
        <ul className={`file-send-list${expanded ? " is-expanded" : ""}`}>
          {visibleItems.map((item, idx) => {
            const active = item.state === "sending" || item.state === "finishing" || item.state === "downloading" || item.state === "paused" || item.state === "waiting";
            return (
              <li key={`${idx}-${item.name}`} className={`file-send-item is-${item.state}${active ? " is-current" : ""}`}>
                {itemGlyph(item, phase)}
                <span className="file-send-item-name" title={item.name}>{item.name}</span>
                <span className="file-send-item-meta" title={item.error}>{itemMeta(item, phase, targetComputer, receivingHere)}</span>
              </li>
            );
          })}
        </ul>
        {collapsible && (
          <button type="button" className="file-send-toggle" onClick={() => setExpanded(v => !v)}>
            {expanded ? "Show fewer files" : `Show all ${items.length} files${collapseSummary ? ` · ${collapseSummary}` : ""}`}
          </button>
        )}
      </div>
    )}
    <InlineError>{error || send.error}</InlineError>
    {state === "failed" && <ReportLink className="btn-quiet" about={`${send.source ? "Receiving" : "Sending"} files failed${reason ? `: ${reason}` : ""}`} />}
  </div>;
}
