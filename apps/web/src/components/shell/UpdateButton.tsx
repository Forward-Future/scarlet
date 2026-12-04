import { useEffect, useId, useState, type ReactNode } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import { useAppUpdate } from "../../lib/appUpdate";
import { computerNames, useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { desktop } from "../../lib/desktop";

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
  const news = useChanges(revision);
  return <span id={id} role="tooltip" className="update-hint"><span>
    <span className="text-fg">{title}</span>
    <span>You’re on {__SCARLET_VERSION__}{__SCARLET_REVISION__ && <>, build {build(__SCARLET_REVISION__)}</>}.</span>
    {children}
    {news.length > 0 && <span className="update-hint-news">
      <span className="text-fg">What’s new</span>
      <ul>{news.slice(0, MOST_CHANGES).map((change, i) => <li key={i}>{change}</li>)}</ul>
      {news.length > MOST_CHANGES && <span>And {news.length - MOST_CHANGES} more in Settings › About once it’s installed.</span>}
    </span>}
  </span></span>;
}

/** What one of the editor's other computers has ready, in the words the button uses for this one. */
const readyThere = (computer: ComputerUpdate) => computer.release ? <>version {computer.ready}</> : <>build {build(computer.ready)}</>;

/** What hovering says about the editor's other computers that only someone there can update, or that couldn't. */
function OtherComputersNotes({ computers }: { computers: ComputerUpdate[] }) {
  return computers.map(computer => <span key={computer.id}>{computer.name}: {computer.blocked ?? computer.error}</span>);
}

/**
 * The update, as one small control. It appears when the updater starts building a new version and shows how far along
 * the build is. Once the build is verified it becomes the button that restarts into it. A newer build takes over the control
 * while it is under way. It sits at the top right of the window, and Settings › About says the same.
 *
 * The editor's other computers (Settings › Connections) are updated from here too, as T3 Code does: one with its update
 * ready joins the restart here ("Update both computers"), or has the button to itself ("Update Mac Studio") when this
 * one has nothing to install. Each installs its own update and opens again by itself.
 */
export function UpdateButton({ fallback = null }: { fallback?: ReactNode } = {}) {
  const { ready, restarting, error, release, updating, percent, install, clearRefusal } = useAppUpdate();
  const others = useOtherComputersUpdate();
  const { asking, error: refused } = others;
  const hint = useId();
  const notes = [...others.blocked, ...others.ready.filter(computer => computer.error)];
  const leave = () => { clearRefusal(); others.clearError(); };

  if (restarting || (ready && !updating)) {
    const along = others.ready;
    const shown = error || refused;
    return <aside className="update-control update-corner" aria-label="Scarlet update" onPointerLeave={leave} onBlur={leave}>
      <button type="button" className="update-button" disabled={restarting || asking}
        onClick={() => install(along.length ? others.request : undefined)}
        aria-describedby={ready && !shown ? hint : undefined}>
        <span className="update-button-dot" aria-hidden="true" />
        {restarting || asking ? "Restarting…" : along.length === 1 ? "Update both computers" : along.length ? "Update all computers" : "Restart to update"}
      </button>
      {shown ? <span role="alert" className="update-button-error">{shown}</span>
        : ready && <UpdateHint id={hint} revision={ready} title={release ? <>Version {ready} is ready</> : <>Build {build(ready)} is ready</>}>
          {along.length ? <span>Updating restarts Scarlet here and on {computerNames(along)}, and each opens again by itself. An edit Scarlet is working on picks up where it left off.</span>
            : <span>Restarting installs it and brings you back here. An edit Scarlet is working on picks up where it left off.</span>}
          <OtherComputersNotes computers={notes} />
        </UpdateHint>}
    </aside>;
  }
  if (others.ready.length) {
    const [first] = others.ready;
    return <aside className="update-control update-corner" aria-label="Scarlet update" onPointerLeave={leave} onBlur={leave}>
      <button type="button" className="update-button" disabled={asking} onClick={others.request} aria-describedby={refused ? undefined : hint}>
        <span className="update-button-dot" aria-hidden="true" />
        {asking ? "Updating…" : others.ready.length === 1 ? `Update ${first!.name}` : `Update ${others.ready.length} computers`}
      </button>
      {refused ? <span role="alert" className="update-button-error">{refused}</span>
        : <UpdateHint id={hint} revision={first!.ready} title={others.ready.length === 1
          ? <>{first!.name} has {readyThere(first!)} ready</> : <>{others.ready.length} of your computers have an update ready</>}>
          {others.ready.length > 1 && others.ready.map(computer => <span key={computer.id}>{computer.name}: {readyThere(computer)}</span>)}
          <span>Updating restarts Scarlet on {computerNames(others.ready)}, and each opens again by itself. An edit Scarlet is working on there picks up where it left off.</span>
          <OtherComputersNotes computers={notes} />
        </UpdateHint>}
    </aside>;
  }
  if (!updating && others.restarting.length) return <aside className="update-control update-corner" aria-label="Scarlet update">
    <span role="status" className="update-button" aria-describedby={hint}>
      <svg className="update-button-ring animate-spin" viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r="5" />
        <circle cx="7" cy="7" r="5" strokeDasharray={RING} strokeDashoffset={RING * 0.7} />
      </svg>
      Updating {others.restarting.length === 1 ? others.restarting[0]!.name : `${others.restarting.length} computers`}…
    </span>
    <span id={hint} role="tooltip" className="update-hint"><span>
      <span>{computerNames(others.restarting)} {others.restarting.length === 1 ? "is" : "are"} installing the update and will open again by {others.restarting.length === 1 ? "itself" : "themselves"}.</span>
    </span></span>
  </aside>;
  if (!updating && (others.blocked.length || refused)) return <aside className="update-control update-corner" aria-label="Scarlet update">
    {refused ? <button type="button" className="update-button" onClick={others.clearError} aria-describedby={hint}>Dismiss update message</button>
      : <span role="status" tabIndex={0} className="update-button" aria-describedby={hint}>
          {others.blocked.some(computer => computer.error) ? "Check update on" : "Update available on"} {computerNames(others.blocked)}
        </span>}
    <span id={hint} role={refused ? "alert" : "tooltip"} className={refused ? "update-button-error" : "update-hint"}><span>
      {refused || <OtherComputersNotes computers={others.blocked} />}
    </span></span>
  </aside>;
  if (!updating) return fallback;
  return <aside className="update-control update-corner" aria-label="Scarlet update">
    <span role="status" className="update-button" aria-label={`Updating Scarlet, ${percent}% ${release ? "downloaded" : "built"}`} aria-describedby={hint}>
      <svg className="update-button-ring" viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r="5" />
        <circle cx="7" cy="7" r="5" strokeDasharray={RING} strokeDashoffset={RING * (1 - percent / 100)} />
      </svg>
      Updating
      <span className="update-button-figure">{percent}%</span>
    </span>
    <UpdateHint id={hint} revision={updating.revision} title={release ? <>Updating to version {updating.revision}</> : <>Updating to build {build(updating.revision)}</>}>
      <span>Scarlet is {release ? "downloading" : "building"} it in the background. Keep working: this becomes Restart to update when it’s ready.</span>
    </UpdateHint>
  </aside>;
}
