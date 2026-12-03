import { useState } from "react";
import type { FileSend } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { fmtBytes, pct, remainingTimeLabel } from "../../lib/format";
import { cachedComputer, changeFileSend } from "../../lib/linkedDevices";
import { ActivityProgress, InlineError } from "../ui/primitives";

/** Files on their way to a project on another computer: how far they are, with Pause and Cancel. */
export function SendProgress({ send }: { send: FileSend }) {
  const [error, setError] = useState("");
  const { state, sent, total, rate } = send;
  const computer = cachedComputer(send.destination).name;
  const change = (method: "PUT" | "DELETE", body?: unknown) => {
    setError("");
    void changeFileSend(method, send.id, body).catch(e => setError(errorMessage(e)));
  };
  const amount = total ? `${pct(Math.min(sent / total, 0.99))} · ${fmtBytes(sent)} of ${fmtBytes(total)}` : "";
  // Every byte has left, and the other computer is reading the last file.
  const finishing = state === "sending" && sent >= total;
  const status = finishing ? (total ? "Finishing…" : "Downloading…") : [
    state === "paused" ? "Paused" : state === "waiting" ? `Waiting for ${computer}` : "",
    amount, state === "sending" && rate ? remainingTimeLabel((total - sent) / rate) : "",
  ].filter(Boolean).join(" · ");
  return <div className="file-send">
    <div className="file-send-head">
      <span title={send.name}>{state === "failed" ? "Some files weren’t sent" : `Sending ${send.files === 1 ? send.name : `file ${send.file} of ${send.files}`}`}</span>
      {state === "failed" ? <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: false })}>Retry</button>
        : <button type="button" className="btn-quiet" onClick={() => change("PUT", { paused: state !== "paused" })}>{state === "paused" ? "Resume" : "Pause"}</button>}
      <button type="button" className="btn-quiet" onClick={() => change("DELETE")}>{state === "failed" ? "Dismiss" : "Cancel"}</button>
    </div>
    <ActivityProgress label={`Sending files to ${computer}`} value={finishing || !total ? undefined : sent / total}>{status}</ActivityProgress>
    <InlineError>{error || send.error}</InlineError>
  </div>;
}
