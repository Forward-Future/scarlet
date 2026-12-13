import { useEffect } from "react";
import { clock } from "@scarlet/timeline";
import type { Thread, VersionSummary } from "@scarlet/shared";
import { QueuedImg } from "../../components/review/QueuedImg";
import { Icon } from "../../components/ui/primitives";
import { plural } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import type { UnifiedRailRow } from "./railStore";
import { letGo } from "./types";
import "./firstEditResult.css";

/** Follow the saves of this request back from the actual video, including saves applied on a newer version. */
function runningTimes(thread: Thread, versions: VersionSummary[] | undefined) {
  if (!versions) return;
  const byVersion = new Map(versions.map(v => [v.version, v]));
  const saved = new Set(thread.changes.filter(c => c.state === "approved").map(c => c.appliedVersion ?? c.toVersion));
  const after = versions.find(v => v.isHead);
  if (!after || !saved.has(after.version)) return;
  let before: VersionSummary | undefined = after;
  while (before && saved.delete(before.version)) before = before.parent ? byVersion.get(before.parent) : undefined;
  // If someone else saved in the middle, the two lengths would also count their work.
  if (saved.size || !before?.duration || !after.duration || clock(before.duration) === clock(after.duration)) return;
  // Match the sample's rounded original length and the finished time on the player clock.
  const from = clock(Math.round(before.duration)), to = clock(after.duration);
  if (from === to) return;
  return { from, to, shorter: before.duration > after.duration };
}

export function FirstEditResult({ thread, rows, thumbnail, open }: {
  thread: Thread;
  rows: UnifiedRailRow[];
  thumbnail(time: number): string | undefined;
  open(): void;
}) {
  const versions = useProjectStore(s => s.current?.versions);
  const revision = useProjectStore(s => s.current?.historyRevision);
  useEffect(() => {
    if (!versions) void useProjectStore.getState().loadVersions().catch(() => {});
  }, [versions, revision]);
  const times = runningTimes(thread, versions);
  const cuts = rows.every(row => row.editKind === "cut" || row.editRef?.beforeCut);
  const kind = cuts ? "cut" : "edit";
  const count = plural(rows.length, kind);
  const center = Math.floor((rows.length - 1) / 2);
  // The middle still loads first. Only these three images use a still slot while Done is folded.
  const frames = new Set([center, 0, rows.length - 1]);
  return <div className="first-edit-result">
    <div className="result-frames" aria-hidden="true">
      {[...frames].map(i => {
        const src = thumbnail(rows[i]!.displayAt);
        return src && <QueuedImg key={src + i} src={src} alt="" data-position={i === center ? "center" : i === 0 ? "left" : "right"}
          onLoad={event => { event.currentTarget.dataset.loaded = ""; }}
          onError={event => { event.currentTarget.dataset.failed = ""; }} />;
      })}
    </div>
    <div className="result-length" data-hours={times && (times.from.length > 5 || times.to.length > 5) || undefined}>
      {times ? <><span>{times.from}</span><Icon name="arrow" size={22} /><span className="sr-only"> to </span>{times.to}</> : count + " applied"}
    </div>
    <p>{times && <>I made {count}{cuts && times.shorter ? " to shorten your video" : ""}.<br /></>}
      {rows.length === 1 ? "You can still change it." : "You can still change any of them."}</p>
    <button type="button" onClick={letGo(open)}>See {rows.length === 1 ? kind : kind + "s"} in Done<Icon name="chevron" size={12} /></button>
  </div>;
}
