import { useEffect } from "react";
import { useAppUpdate } from "../../lib/appUpdate";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { pendingUpdateRevision, useUpdateChanges } from "../../lib/updateChanges";
import { ExpandableChanges } from "./Changelog";
import { ComputerUpdates, type UpdateTargets } from "./ComputerUpdates";

export function UpdateSettings() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const revision = pendingUpdateRevision(local, others);
  // Refresh the list on entry. Only Check asks the computers to contact their updaters.
  useEffect(() => { void others.refresh(); }, [others.refresh]);
  useEffect(() => local.clearRefusal, [local.clearRefusal]);
  return <div className="card update-settings">
    <ComputerUpdates local={local} others={others} check={check} />
    <UpdateFooterNote local={local} others={others} />
    {revision && <UpdateNews key={revision} revision={revision} />}
  </div>;
}

function UpdateNews({ revision }: { revision: string }) {
  const { changes: news } = useUpdateChanges(revision);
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
