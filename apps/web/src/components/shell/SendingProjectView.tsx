import { useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import type { FileSend, FileSendItem, FileSendPhase } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { clock } from "@scarlet/timeline";
import { api, errorMessage } from "../../lib/client";
import { cachedComputer, changeFileSend } from "../../lib/linkedDevices";
import { sendItemCanPreview, sendItemFrameUrl } from "../../lib/sendThumbnails";
import { itemMeta, sendStatus } from "../media/SendProgress";
import { DotList, Icon, InlineError, Spinner, type IconName } from "../ui/primitives";
import { ReportLink } from "./ReportLink";
import { SlowProgressReport } from "./SlowProgressReport";
import "./sending-project.css";

const AUDIO = /\.(wav|mp3|m4a|aac|flac|aif|aiff|ogg|opus)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp|svg)$/i;

function glyphFor(name: string): IconName {
  if (AUDIO.test(name)) return "audio";
  if (IMAGE.test(name)) return "image";
  return "film";
}

interface SendEntry {
  sendId: string;
  source?: string;
  index: number;
  item: FileSendItem;
}

/** Several sends to one project read as one: their bytes, speed and files together. */
function combine(sends: FileSend[]): FileSend {
  if (sends.length === 1) return sends[0]!;
  const lead = sends.find(s => s.state === "failed") ?? sends.find(s => s.state === "sending") ?? sends[0]!;
  const items = sends.flatMap(s => s.items ?? [{ name: s.name, size: s.total, sent: s.sent, state: s.state === "failed" ? "failed" : s.state === "paused" ? "paused" : "sending" } satisfies FileSendItem]);
  const rate = sends.reduce((sum, s) => sum + (s.rate ?? 0), 0);
  const reusedFiles = sends.reduce((sum, s) => sum + (s.reusedFiles ?? 0), 0);
  const reusedBytes = sends.reduce((sum, s) => sum + (s.reusedBytes ?? 0), 0);
  return {
    ...lead,
    sent: sends.reduce((sum, s) => sum + s.sent, 0),
    total: sends.reduce((sum, s) => sum + s.total, 0),
    rate: rate || undefined,
    files: items.length,
    items,
    ...(reusedFiles > 0 && { reusedFiles, reusedBytes }),
  };
}

function entriesOf(sends: FileSend[]): SendEntry[] {
  return sends.flatMap(send => {
    if (send.items?.length) {
      return send.items.map((item, index) => ({ sendId: send.id, source: send.source, index, item }));
    }
    const state: FileSendItem["state"] = send.state === "failed" ? "failed" : send.state === "paused" ? "paused" : send.state === "waiting" ? "waiting" : "sending";
    return [{
      sendId: send.id,
      source: send.source,
      index: Math.max(0, (send.file || 1) - 1),
      item: { name: send.name, size: send.total, sent: send.sent, state },
    }];
  });
}

function Poster({ sendId, source, index, item, media, phase }: { sendId: string; source?: string; index: number; item: FileSendItem; media?: MediaAsset; phase?: FileSendPhase }) {
  const arrived = item.state === "done";
  const remoteSrc = arrived && media && media.kind !== "audio"
    ? api.frameUrl(media.id, media.duration ? Math.min(1, media.duration / 2) : 0, 640)
    : undefined;
  const localSrc = !source && !remoteSrc && media?.kind !== "audio" && sendItemCanPreview(item.name)
    ? sendItemFrameUrl(sendId, index, 640)
    : undefined;
  const src = remoteSrc ?? localSrc;
  const [failedSrc, setFailedSrc] = useState<string>();
  const picture = !!src && src !== failedSrc;
  const share = item.size > 0 ? Math.min(item.sent / item.size, 1) : 0;
  const checking = item.state === "sending" && phase === "checking";
  const busy = item.state === "finishing" || item.state === "downloading" || checking;
  const tag = checking ? "Checking…"
    : item.state === "sending" ? `${Math.floor(share * 100)}%`
    : item.state === "queued" ? "Queued"
      : item.state === "paused" ? "Paused"
        : item.state === "waiting" ? "Waiting"
          : item.state === "failed" ? "Failed"
            : busy ? "Saving…" : "";
  return (
    <div className={`sending-poster is-${item.state}${picture ? " has-picture" : ""}`}>
      {picture
        ? <img src={src} alt="" draggable={false} onError={() => setFailedSrc(src)} />
        : <span className="sending-poster-glyph" aria-hidden="true"><Icon name={glyphFor(item.name)} size={22} /></span>}
      {item.state === "sending" && !checking && <span className="sending-poster-fill" style={{ "--share": share } as CSSProperties} aria-hidden="true" />}
      {arrived && <span className="sending-poster-chip is-ready"><Icon name="check" size={10} /> {item.reused ? "Already there" : "Ready"}</span>}
      {tag && <span className="sending-poster-chip is-state">{busy && <Spinner className="sending-poster-spin" />}{tag}</span>}
      {arrived && media?.duration ? <span className="sending-poster-chip is-length">{clock(media.duration)}</span> : null}
    </div>
  );
}

/**
 * A new project on another computer whose footage is still on its way there from this one. Nothing in it can be edited
 * yet, so the whole window is the sending: each file as a poster that fills as it goes, with Pause and Cancel. The
 * project opens as usual once the last file is in.
 */
export function SendingProjectView({ projectName, computer, sends, media }: {
  projectName: string;
  computer: string;
  sends: FileSend[];
  media: MediaAsset[];
}) {
  const [error, setError] = useState("");
  const send = combine(sends);
  const { state } = send;
  const statusComputer = send.source ? cachedComputer(send.source).name : computer;
  const { statusParts, route, barValue, phase } = sendStatus(send, statusComputer);
  const entries = entriesOf(sends);
  const allFromPeers = sends.every(s => !!s.source);
  // Once one failed, Retry and Dismiss are about that one: the others carry on, or stay paused, as they were.
  const about = state === "failed" ? sends.filter(s => s.state === "failed") : sends;
  const reason = state === "failed" && send.items?.find(item => item.error)?.error;
  const change = (method: "PUT" | "DELETE", body?: unknown) => {
    setError("");
    void Promise.all(about.map(s => changeFileSend(
      method,
      s.id,
      body,
      ...(s.source ? [s.source, ...(s.remote ? [s.destination] : [])] : []),
    ))).catch(e => setError(errorMessage(e)));
  };
  const heading = state === "failed"
    ? (entries.length === 1 ? `Couldn’t ${allFromPeers ? "copy" : "send"} ${send.name}` : `Some files weren’t ${allFromPeers ? "copied" : "sent"}`)
    : allFromPeers ? `Copying to ${computer}` : `Sending to ${computer}`;
  const columns = Math.min(entries.length, 3);

  return (
    <div className="sending-project">
      <header className="sending-project-head" data-tauri-drag-region="deep">
        <Link to="/" className="sending-project-back" aria-label="Back to projects" title="Back to projects">
          <span className="rotate-180 inline-flex"><Icon name="arrow" size={14} /></span>
        </Link>
        <div className="sending-project-title" data-tauri-drag-region>
          <span className="sending-project-name">{projectName}</span>
          <span className="sending-project-computer"><span className="sending-project-dot" aria-hidden="true" />{computer}</span>
        </div>
      </header>
      <main className="sending-project-body">
        <section className="sending-project-panel" aria-label="Sending footage">
          <div className="sending-project-top">
            <h1>{heading}</h1>
            <div className="sending-project-actions">
              {state === "failed"
                ? <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: false })}>Retry</button>
                : <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: state !== "paused" })}>{state === "paused" ? "Resume" : "Pause"}</button>}
              <button type="button" className="btn-quiet" onClick={() => change("DELETE")}>{state === "failed" ? "Dismiss" : "Cancel"}</button>
            </div>
          </div>
          <progress className="activity-progress sending-project-bar" aria-label={`${allFromPeers ? "Copying" : "Sending"} files to ${computer}`} value={barValue} max={1} />
          <p role="status" className="sending-project-status tnum">
            <DotList items={[
              ...statusParts.map((part, i) => (
                i === 0 && part.length > 36
                  ? <span key={i} className="whitespace-normal [overflow-wrap:anywhere]">{part}</span>
                  : part
              )),
              route && <span key="route" className={`file-send-route${route.relay ? " is-relay" : ""}`} title={route.tip}>{route.label}</span>,
            ]} />
          </p>
          {(phase === "sending" || phase === "stalled") && send.sent < send.total && (
            <SlowProgressReport key={`${send.id}-${send.file}`} progress={send.sent} />
          )}
          <InlineError>{error || send.error}</InlineError>
          {state === "failed" && <ReportLink key={send.id} className="btn-quiet" about={`Sending files failed${reason ? `: ${reason}` : ""}`} />}
          <ul className={`sending-project-grid${columns === 1 ? " is-single" : ""}`} style={{ "--columns": columns } as CSSProperties}>
            {entries.map(({ sendId, source, index, item }) => (
              <li key={`${source ?? ""}-${sendId}-${index}-${item.name}`} className="sending-card">
                <Poster sendId={sendId} source={source} index={index} item={item} phase={phase} media={item.state === "done" ? media.find(m => m.name === item.name) : undefined} />
                <span className="sending-card-name" title={item.name}>{item.name}</span>
                <span className="sending-card-meta tnum" title={item.error}>{itemMeta(item, phase, computer)}</span>
              </li>
            ))}
          </ul>
          <p className="sending-project-note">The project opens here once everything has arrived. You can go back to Projects: sending carries on while Scarlet is open.</p>
        </section>
      </main>
    </div>
  );
}
