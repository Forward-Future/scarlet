import { ComputerUpdates } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";

/** About shows the same choices as the corner, with room to leave the list open. */
export function UpdateSettings() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  const { restarting, updating, percent, install, clearRefusal } = local;
  const restartable = restarting || local.canInstall;
  const showCheck = !others.visible && !updating && !restarting;

  return <div className="about-updates" onPointerLeave={others.visible ? undefined : clearRefusal}>
    {others.visible ? <ComputerUpdates local={local} others={others} check={check} />
      : restartable ? <button type="button" className="btn-primary" disabled={restarting} onClick={() => install()}>
        {restarting ? "Restarting…" : "Restart to update"}
      </button> : updating && <button type="button" className="btn-primary" disabled>Updating {percent}%</button>}
    {showCheck && <button type="button" className={restartable ? "btn-ghost" : "btn-primary"}
      disabled={check.checking} onClick={check.check}>Check for updates</button>}
    {!others.visible && check.published && <button type="button" className="btn-ghost" onClick={check.download}>
      Get Scarlet {check.published.version}
    </button>}
    {!others.visible && <span role="status">
      {typeof check.status === "string" ? check.status
        : check.status.readyVersion ? `Version ${check.status.readyVersion} is ready.` : "Update ready"}
    </span>}
  </div>;
}
