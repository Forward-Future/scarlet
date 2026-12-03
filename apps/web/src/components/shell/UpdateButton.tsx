import { useEffect, useId, useState, type ReactNode } from "react";
import { useAppUpdate } from "../../lib/appUpdate";
import { desktop } from "../../lib/desktop";
import { changesSince, parseChangelog, plainChange } from "../../lib/changelog";

const RING = 2 * Math.PI * 5;
const build = (revision: string) => <span className="font-mono">{revision.slice(0, 7)}</span>;
const MOST_CHANGES = 6;

// What each build's changelog adds to this one's, read once per build from the updater's checkout.
const changes = new Map<string, Promise<string[]>>();
function changesIn(revision: string) {
  let read = changes.get(revision);
  if (!read) {
    // Nothing read is not kept: the updater can name a build before its checkout has fetched it.
    read = desktop.updateChangelog(revision).then(text => text ? changesSince(parseChangelog(text)) : undefined, () => undefined)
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
      <ul>{news.slice(0, MOST_CHANGES).map(change => <li key={change}>{plainChange(change)}</li>)}</ul>
      {news.length > MOST_CHANGES && <span>And {news.length - MOST_CHANGES} more in Settings › About once it’s installed.</span>}
    </span>}
  </span></span>;
}

/**
 * The update, as one small control. It appears when the updater starts building a new version and shows how far along
 * the build is. Once the build is verified it becomes the button that restarts into it. A newer build takes over the control
 * while it is under way. It sits at the top right of the window, and Settings › About says the same.
 */
export function UpdateButton() {
  const { ready, restarting, error, release, updating, percent, install, clearRefusal } = useAppUpdate();
  const hint = useId();

  if (restarting || (ready && !updating)) return <aside className="update-control update-corner" aria-label="Scarlet update"
    onPointerLeave={clearRefusal} onBlur={clearRefusal}>
    <button type="button" className="update-button" disabled={restarting} onClick={install}
      aria-describedby={ready && !error ? hint : undefined}>
      <span className="update-button-dot" aria-hidden="true" />
      {restarting ? "Restarting…" : "Restart to update"}
    </button>
    {error ? <span role="alert" className="update-button-error">{error}</span>
      : ready && <UpdateHint id={hint} revision={ready} title={release ? <>Version {ready} is ready</> : <>Build {build(ready)} is ready</>}>
        <span>Restarting installs it and brings you back here. An edit Scarlet is working on picks up where it left off.</span>
      </UpdateHint>}
  </aside>;
  if (!updating) return null;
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
