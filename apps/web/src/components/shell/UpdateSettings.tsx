import { useEffect, useState } from "react";
import { useAppUpdate } from "../../lib/appUpdate";
import { changesSince, parseChangelog } from "../../lib/changelog";
import { desktop } from "../../lib/desktop";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { ExpandableChanges } from "./Changelog";
import { ComputerUpdates, type UpdateTargets } from "./ComputerUpdates";

export function UpdateSettings() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const revision = local.updating?.revision ?? local.ready ?? others.ready[0]?.ready;
  // Refresh the list on entry. Only Check asks the computers to contact their updaters.
  useEffect(() => { void others.refresh(); }, [others.refresh]);
  useEffect(() => local.clearRefusal, [local.clearRefusal]);
  return <div className="card update-settings">
    <ComputerUpdates local={local} others={others} check={check} />
    <UpdateFooterNote local={local} others={others} />
    {revision && <UpdateNews key={revision} revision={revision} />}
  </div>;
}

// What each build's changelog adds to this one's, read once per build from the updater's checkout.
const changes = new Map<string, Promise<string[]>>();
function changesIn(revision: string) {
  let read = changes.get(revision);
  if (!read) {
    // Nothing read is not kept: the updater can name a build before its checkout has fetched it.
    read = desktop.updateChangelog(revision)
      .then(text => text ? changesSince(parseChangelog(text)) : undefined)
      .catch(() => undefined)
      .then(list => { if (!list) changes.delete(revision); return list ?? []; });
    changes.set(revision, read);
  }
  return read;
}
/** How long the page waits before reading again a build's changelog that wasn't there yet, and how many times. */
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
  return <section className="update-hint-news" aria-labelledby="pending-changes-heading">
    <h2 id="pending-changes-heading">In this update</h2>
    <ExpandableChanges changes={news} limit={6} />
  </section>;
}

function UpdateFooterNote({ local, others }: UpdateTargets) {
  const peersPreparing = others.computers.some(
    c => !c.ready && !c.restarting && !c.blocked && !c.unavailable && !c.error && c.preparingPercent != null,
  );
  if (local.restarting) {
    return <p className="update-panel-note">Installing the update and reopening right where you left off.</p>;
  }
  if (local.updating) {
    return <p className="update-panel-note">
      {local.release ? "Downloading" : "Preparing"} in the background — keep editing, then restart when ready.
    </p>;
  }
  if (local.canInstall && !local.error) {
    return <p className="update-panel-note">Scarlet will restart to install the update and reopen where you left off.</p>;
  }
  if (peersPreparing) {
    return <p className="update-panel-note">Scarlet will restart on each computer when you install its update.</p>;
  }
  return null;
}
