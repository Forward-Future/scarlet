import { useEffect, useState } from "react";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { Icon, Modal } from "../ui/primitives";
import { UpdateActions, ComputerUpdates, readyCount, type UpdateTargets } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { desktop } from "../../lib/desktop";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate, useReleaseChecks } from "../../lib/publishedUpdate";

const RING = 2 * Math.PI * 5;
const MOST_CHANGES = 6;

// What each build's changelog adds to this one's, read once per build from the updater's checkout.
const changes = new Map<string, Promise<string[]>>();
function changesIn(revision: string) {
  let read = changes.get(revision);
  if (!read) {
    // Nothing read is not kept: the updater can name a build before its checkout has fetched it.
    // Leave the bundled release history out of startup until there's an update to compare.
    read = desktop.updateChangelog(revision).then(async text => {
      if (!text) return;
      const { changesSince, parseChangelog, plainChange } = await import("../../lib/changelog");
      return changesSince(parseChangelog(text)).map(plainChange);
    }).catch(() => undefined)
      .then(list => { if (!list) changes.delete(revision); return list ?? []; });
    changes.set(revision, read);
  }
  return read;
}
/** How long the dialog waits before reading again a build's changelog that wasn't there yet, and how many times. */
const REREAD_MS = 15_000, REREADS = 8;

function useChanges(revision: string) {
  const [found, setFound] = useState<{ revision: string; changes: string[] } | null>(null);
  const [reread, setReread] = useState(0);
  useEffect(() => setReread(0), [revision]);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void changesIn(revision).then(list => {
      if (!current) return;
      setFound({ revision, changes: list });
      if (!changes.has(revision) && reread < REREADS) timer = setTimeout(() => setReread(n => n + 1), REREAD_MS);
    });
    return () => { current = false; clearTimeout(timer); };
  }, [revision, reread]);
  return found?.revision === revision ? found.changes : [];
}

function UpdateNews({ revision }: { revision: string }) {
  const news = useChanges(revision);
  if (!news.length) return null;
  return <span className="update-hint-news">
    <span className="text-fg">What’s new</span>
    <ul>{news.slice(0, MOST_CHANGES).map((change, i) => <li key={i}>{change}</li>)}</ul>
    {news.length > MOST_CHANGES && <span>And {news.length - MOST_CHANGES} more in Settings › About once it’s installed.</span>}
  </span>;
}

/** The header and editor menu keep checking even with the dialog closed. */
export function useUpdateMenu() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  useReleaseChecks(updateSource() ? null : __SCARLET_RELEASE_CHANNEL__);
  const published = usePublishedUpdate();
  const count = readyCount({ local, others });
  const available = count > 0 || !!published;
  const error = local.error || others.error || others.computers.find(c => c.error)?.error;
  const warning = error || (available ? "Scarlet update available" : undefined);
  const activity = local.restarting ? "Restarting Scarlet…"
    : local.updating ? `Updating Scarlet · ${local.percent}%`
    : others.asking || others.computers.some(c => c.restarting) ? "Updating Scarlet…" : undefined;
  const title = warning || activity || "Scarlet updates";
  return { available, warning, activity, title, count, progress: local.updating ? local.percent : undefined,
    refresh: others.visible ? others.refresh : undefined };
}

function UpdateProgressRing({ percent }: { percent: number }) {
  return <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle cx="7" cy="7" r="5" />
    <circle cx="7" cy="7" r="5" strokeDasharray={RING} strokeDashoffset={RING * (1 - percent / 100)} />
  </svg>;
}

export function UpdateShortcut({ updates, onClick }: { updates: ReturnType<typeof useUpdateMenu>; onClick: () => void }) {
  const { available, warning, title, progress } = updates;
  const label = available ? "Update Scarlet" : "Scarlet updates";
  const style = available ? "btn-quiet min-h-8 whitespace-normal leading-tight text-ok"
    : `btn-icon shrink-0${warning ? " text-warn" : ""}`;
  return <button type="button" className={style} aria-haspopup="dialog"
    aria-label={label} aria-description={title !== label ? title : undefined} title={title} onClick={onClick}>
    {available ? label : progress != null ? <UpdateProgressRing percent={progress} /> : <Icon name="refresh" size={15} />}
  </button>;
}

export function UpdatesDialog({ onClose }: { onClose: () => void }) {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const revision = local.updating?.revision ?? local.ready ?? others.ready[0]?.ready;
  return <Modal open title="Scarlet updates"
    headerAction={<UpdateActions local={local} others={others} check={check} />}
    onClose={() => { local.clearRefusal(); onClose(); }} focusSelf>
    <ComputerUpdates local={local} others={others} check={check} showHeading={false} />
    {revision && <div className="text-[12px] text-muted"><UpdateNews revision={revision} /></div>}
  </Modal>;
}

/** Outside the editor the header owns the dialog. Opening it only reads update status. */
export function UpdateButton() {
  const updates = useUpdateMenu();
  const [open, setOpen] = useState(false);
  return <>
    <UpdateShortcut updates={updates} onClick={() => { void updates.refresh?.(); setOpen(true); }} />
    {open && <UpdatesDialog onClose={() => setOpen(false)} />}
  </>;
}
