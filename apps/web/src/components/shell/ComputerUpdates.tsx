import type { ReactNode } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import type { useAppUpdate } from "../../lib/appUpdate";
import { cachedComputer } from "../../lib/linkedDevices";
import type { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import type { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { ComputerIcon } from "../ui/ComputerIcon";

export type UpdateTargets = {
  local: ReturnType<typeof useAppUpdate>;
  others: ReturnType<typeof useOtherComputersUpdate>;
};

export function readyCount({ local, others }: UpdateTargets) {
  return others.ready.length + Number(local.canInstall);
}

function ComputerRow({ device, here, status, children }: {
  device: Pick<ComputerUpdate, "name" | "kind">; here?: boolean; status: string; children?: ReactNode;
}) {
  const unnamed = here && device.name === "This device";
  return <div className="computer-update-row">
    <ComputerIcon device={device} size={18} />
    <div>
      <strong>{unnamed ? "This computer" : device.name}</strong>{here && !unnamed && <span> · This computer</span>}
      <div aria-live="polite">{status}</div>
    </div>
    {children}
  </div>;
}

export function ComputerUpdates({ local, others, check }: UpdateTargets & { check: ReturnType<typeof useLocalUpdateCheck> }) {
  const count = readyCount({ local, others });
  const busy = local.restarting || others.asking;
  const hereStatus = local.restarting ? "Restarting Scarlet…"
    : local.updating ? `Preparing update · ${local.percent}%`
    : check.message || "No update ready";
  const groupLabel = count === 2
    ? local.canInstall ? "Update both computers" : "Update both linked computers"
    : local.canInstall ? `Update all ${count} computers` : `Update all ${count} linked computers`;

  function update(label: string, run: () => void) {
    return <button type="button" className={count === 1 ? "btn-primary" : "btn-ghost"}
      aria-label={label} disabled={busy} onClick={run}>Update</button>;
  }

  return <section className="computer-updates" aria-label="Scarlet updates">
    <h2>Scarlet updates</h2>
    <ComputerRow device={cachedComputer()} here status={hereStatus}>
      {local.canInstall ? update("Update this computer", () => local.install())
        : !local.updating && !local.restarting && (check.published
          ? <button type="button" className="btn-ghost" onClick={check.download}>Download</button>
          : <button type="button" className="btn-ghost" aria-label="Check this computer for updates"
            disabled={check.checking || busy} onClick={check.check}>Check</button>)}
    </ComputerRow>
    {others.computers.map(computer => {
      const { id, name, restarting, blocked, error, ready, release } = computer;
      const status = restarting ? "Restarting Scarlet…" : others.pending.includes(id) ? "Requesting update…"
        : blocked || error || (release ? `Version ${ready} is ready.` : `Build ${ready.slice(0, 7)} is ready.`);
      return <ComputerRow key={id} device={computer} status={status}>
        {!restarting && !blocked && update(`Update ${name}`, () => { local.clearRefusal(); void others.requestOne(computer); })}
      </ComputerRow>;
    })}
    {count > 0 && <p>Scarlet will restart on each computer you update.</p>}
    {count > 1 && <button type="button" className="btn-primary" disabled={busy}
      onClick={() => local.canInstall ? local.install(others.request) : others.request()}>{groupLabel}</button>}
    {others.error && <div role="alert">
      {others.error}
      <button type="button" className="btn-quiet" onClick={others.clearError}>Dismiss</button>
    </div>}
  </section>;
}
