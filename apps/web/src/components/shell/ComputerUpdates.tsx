import type { ReactNode } from "react";
import type { ComputerUpdate } from "@scarlet/shared";
import type { useAppUpdate } from "../../lib/appUpdate";
import { cachedComputer } from "../../lib/linkedDevices";
import type { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { canUpdate, type useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { ComputerIcon } from "../ui/ComputerIcon";

export type UpdateTargets = {
  local: ReturnType<typeof useAppUpdate>;
  others: ReturnType<typeof useOtherComputersUpdate>;
};

export function readyCount({ local, others }: UpdateTargets) {
  return others.ready.length + Number(local.canInstall);
}

function versionLabel(version: string, release: boolean, appVersion?: string) {
  if (release || version === appVersion) return `v${version}`;
  const build = `Build ${version.slice(0, 7)}`;
  return appVersion ? `v${appVersion} · ${build}` : build;
}

function ComputerRow({ device, here, installed, status, working, children }: {
  device: Pick<ComputerUpdate, "name" | "kind">; here?: boolean; installed: string;
  status: string; working?: boolean; children?: ReactNode;
}) {
  const unnamed = here && device.name === "This device";
  return <div className="computer-update-row">
    <ComputerIcon device={device} size={21} />
    <div className="computer-update-details">
      <div className="computer-update-name">
        <strong>{unnamed ? "This computer" : device.name}</strong>
        {here && !unnamed && <span>This computer</span>}
      </div>
      <div className="computer-update-info">
        <span>{installed}</span>
        {status && <span aria-live="polite">{status}</span>}
      </div>
    </div>
    {working ? <span aria-hidden="true" className="computer-update-spinner" /> : children}
  </div>;
}

function peerStatus(computer: ComputerUpdate, pending: boolean) {
  const { restarting, blocked, error, ready, release, unavailable } = computer;
  if (restarting) return "Restarting Scarlet…";
  if (pending) return "Requesting update…";
  if (blocked) return blocked;
  if (error) return error;
  if (unavailable === "offline") return "Offline";
  if (unavailable === "reconnecting") return "Reconnecting…";
  if (unavailable) return computer.version ? "No response" : "";
  return ready ? `${versionLabel(ready, release)} ready` : "No update ready";
}

type UpdateControls = UpdateTargets & { check: ReturnType<typeof useLocalUpdateCheck> };

export function CheckUpdatesButton({ local, others, check }: UpdateControls) {
  return <button type="button" className="btn-ghost computer-updates-check"
    aria-label={others.visible ? "Check for updates" : "Check this computer for updates"}
    disabled={check.checking || local.restarting || !!local.updating || others.asking}
    onClick={() => { void check.check(); if (others.visible) void others.refresh(); }}>Check</button>;
}

export function ComputerUpdates({ local, others, check, showHeading = true }: UpdateControls & { showHeading?: boolean }) {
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
    {showHeading && <header className="computer-updates-header">
      <h2>Scarlet updates</h2>
      <CheckUpdatesButton local={local} others={others} check={check} />
    </header>}
    <ComputerRow device={cachedComputer()} here status={hereStatus} working={local.restarting || !!local.updating}
      installed={local.release ? `v${__SCARLET_VERSION__}` : versionLabel(__SCARLET_REVISION__ || __SCARLET_VERSION__, false, __SCARLET_VERSION__)}>
      {local.canInstall ? update("Update this computer", () => local.install())
        : check.published && <button type="button" className="btn-ghost" onClick={check.download}>Download</button>}
    </ComputerRow>
    {others.computers.map(computer => {
      const { id, name, version, release, appVersion, unavailable } = computer;
      const pending = others.pending.includes(id);
      const installed = version ? versionLabel(version, release, appVersion) : "Version unavailable";
      return <ComputerRow key={id} device={computer} status={peerStatus(computer, pending)}
        installed={unavailable && version ? `Last known ${installed}` : installed} working={computer.restarting || pending}>
        {canUpdate(computer) && update(`Update ${name}`, () => { local.clearRefusal(); void others.requestOne(computer); })}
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
