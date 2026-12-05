import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { usePopoverDismiss } from "../../lib/uiHooks";
import { Icon, Modal } from "../ui/primitives";
import { UpdateActions, ComputerUpdates, readyCount, type UpdateTargets } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { computerNames, useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { desktop } from "../../lib/desktop";
import { updateSource } from "../../lib/updateStatus";
import { usePublishedUpdate } from "../../lib/publishedUpdate";
import { ReleaseUpdateNotice, useReleaseChecks } from "./ReleaseUpdateNotice";

const RING = 2 * Math.PI * 5;
const build = (revision: string) => <span className="font-mono">{revision.slice(0, 7)}</span>;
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
/** How long the hover waits before reading again a build's changelog that wasn't there yet, and how many times. */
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

/**
 * What hovering the control says: which build it is about, which one is running now, what happens next, and what the
 * build brings, in the changelog's words.
 */
function UpdateHint({ id, revision, title, children }: { id: string; revision: string; title: ReactNode; children: ReactNode }) {
  return <span id={id} role="tooltip" className="update-hint"><span>
    <span className="text-fg">{title}</span>
    <span>You’re on {__SCARLET_VERSION__}{__SCARLET_REVISION__ && <>, build {build(__SCARLET_REVISION__)}</>}.</span>
    {children}
    <UpdateNews revision={revision} />
  </span></span>;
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

/** Opening the list never restarts an app. Each action names its own targets. */
function LinkedUpdates({ local, others }: UpdateTargets) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const hint = useId();
  usePopoverDismiss(open, container, trigger, () => setOpen(false));
  useReleaseChecks(updateSource() ? null : __SCARLET_RELEASE_CHANNEL__);
  const check = useLocalUpdateCheck(local);
  const count = readyCount({ local, others });
  const here = local.canInstall;
  const revision = local.updating?.revision ?? local.ready ?? others.ready[0]?.ready;
  const label = local.restarting ? "Restarting…" : others.asking ? "Updating…"
    : local.error || others.error || others.computers.some(c => c.error) ? "Check updates"
    : local.updating ? `Updates · ${local.percent}%`
    : count ? `Updates (${count})` : check.published ? `Get Scarlet ${check.published.version}`
    : others.computers.some(c => c.restarting) ? "Updating…" : "Updates";
  const summary = here && others.ready.length ? `Updates are ready here and on ${computerNames(others.ready)}.`
    : here ? "An update is ready on this computer."
    : others.ready.length ? `Ready on ${computerNames(others.ready)}. No update is ready here.`
    : "See Scarlet versions and updates on your computers.";
  return <aside ref={container} className="update-control update-corner" aria-label="Scarlet update">
    <button ref={trigger} type="button" className="update-button" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-describedby={!open ? hint : undefined}
      onClick={() => { if (!open) void others.refresh(); setOpen(!open); }}>
      {(count > 0 || check.published) && <span className="update-button-dot" aria-hidden="true" />}
      {label}<Icon name="down" size={11} />
    </button>
    {open ? <div id={id} className="computer-updates-popup" data-escape-owner>
      <ComputerUpdates local={local} others={others} check={check} />
    </div> : revision ? <UpdateHint id={hint} revision={revision} title={summary}>
      <span>Choose which computers to update.</span>
    </UpdateHint> : <span id={hint} role="tooltip" className="update-hint"><span>{summary}</span></span>}
  </aside>;
}

/** The editor and Projects keep checking while the updates dialog is closed. */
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
  return { available, warning, activity, count, progress: local.updating ? local.percent : undefined,
    refresh: others.visible ? others.refresh : undefined };
}

function UpdateProgressRing({ percent }: { percent: number }) {
  return <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
    <circle cx="7" cy="7" r="5" />
    <circle cx="7" cy="7" r="5" strokeDasharray={RING} strokeDashoffset={RING * (1 - percent / 100)} />
  </svg>;
}

export function UpdateShortcut({ updates, onClick }: { updates: ReturnType<typeof useUpdateMenu>; onClick: () => void }) {
  const { available, warning, activity, progress } = updates;
  const label = available ? "Scarlet update available" : "Scarlet updates";
  const color = available ? " text-ok" : warning ? " text-warn" : "";
  return <button type="button" className={`btn-icon shrink-0${color}`} aria-haspopup="dialog"
    aria-label={label} title={warning || activity || label} onClick={onClick}>
    {!available && progress != null ? <UpdateProgressRing percent={progress} /> : <Icon name="refresh" size={15} />}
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

export function UpdateButton() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const hint = useId();
  if (others.visible) return <LinkedUpdates local={local} others={others} />;
  const { ready, restarting, error, release, updating, percent, install, clearRefusal } = local;
  if (restarting || local.canInstall) {
    return <aside className="update-control update-corner" aria-label="Scarlet update" onPointerLeave={clearRefusal} onBlur={clearRefusal}>
      <button type="button" className="update-button" disabled={restarting}
        onClick={() => install()} aria-describedby={ready && !error ? hint : undefined}>
        <span className="update-button-dot" aria-hidden="true" />
        {restarting ? "Restarting…" : "Restart to update"}
      </button>
      {error ? <span role="alert" className="update-button-error">{error}</span>
        : ready && <UpdateHint id={hint} revision={ready} title={release ? <>Version {ready} is ready</> : <>Build {build(ready)} is ready</>}>
          <span>Restarting installs it and brings you back here. An edit Scarlet is working on picks up where it left off.</span>
        </UpdateHint>}
    </aside>;
  }
  if (!updating) return !updateSource() && __SCARLET_RELEASE_CHANNEL__ && <ReleaseUpdateNotice channel={__SCARLET_RELEASE_CHANNEL__} />;
  return <aside className="update-control update-corner" aria-label="Scarlet update">
    <span role="status" className="update-button" aria-label={`Updating Scarlet, ${percent}% ${release ? "downloaded" : "built"}`} aria-describedby={hint}>
      <UpdateProgressRing percent={percent} />
      Updating
      <span className="update-button-figure">{percent}%</span>
    </span>
    <UpdateHint id={hint} revision={updating.revision} title={release ? <>Updating to version {updating.revision}</> : <>Updating to build {build(updating.revision)}</>}>
      <span>Scarlet is {release ? "downloading" : "building"} it in the background. Keep working: this becomes Restart to update when it’s ready.</span>
    </UpdateHint>
  </aside>;
}
