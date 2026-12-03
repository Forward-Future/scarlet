import { useEffect, useState } from "react";
import { useAppUpdate } from "../../lib/appUpdate";
import { desktop } from "../../lib/desktop";
import { updateOtherComputers, useOtherComputersUpdate } from "../../lib/otherComputersUpdate";
import { checkPublishedUpdate, usePublishedUpdate } from "../../lib/publishedUpdate";
import { refreshUpdateStatus, updateSource } from "../../lib/updateStatus";

/** The update in Settings › About. It follows the button at the top right, and checks for a newer one when asked. */
export function UpdateSettings() {
  const { ready, restarting, error, release, updating, percent, install, clearRefusal } = useAppUpdate();
  const published = usePublishedUpdate();
  // The editor's other computers with an update ready, updated from here as the button at the top right does.
  const others = useOtherComputersUpdate();
  const [asking, setAsking] = useState(false);
  const othersLabel = (list: { name: string }[]) => list.length === 1 ? list[0]!.name : `${list.length} computers`;
  async function updateOthers() {
    setAsking(true);
    try {
      const failed = await updateOtherComputers(others.ready.map(computer => computer.id));
      if (failed.length) setAnswer({ text: failed.map(computer => `${computer.name}: ${computer.error}`).join(" ") });
    } catch (error) {
      setAnswer({ text: error instanceof Error ? error.message : String(error) });
    } finally {
      setAsking(false);
    }
  }
  const [checking, setChecking] = useState(false);
  // What a check answered, and the build it found, if any.
  const [answer, setAnswer] = useState<{ text: string; found?: string | null } | null>(null);
  // Once the updater moves on, what it is doing now says more than what a check found before.
  useEffect(() => setAnswer(null), [ready, updating?.revision, published]);

  async function check() {
    setChecking(true);
    setAnswer(null);
    try {
      const source = updateSource();
      if (source === "release") {
        const newest = await desktop.checkForRelease();
        setAnswer({ found: newest, text: newest ? `Version ${newest} is available. Scarlet is getting it ready.` : "Scarlet is up to date." });
        refreshUpdateStatus();
        return;
      }
      if (!source && __SCARLET_RELEASE_CHANNEL__) {
        if (!await checkPublishedUpdate(__SCARLET_RELEASE_CHANNEL__)) setAnswer({ text: "Scarlet is up to date." });
        return;
      }
      const latest = await desktop.latestUpdateRevision();
      setAnswer({ found: latest, text: latest === __SCARLET_REVISION__ ? "Scarlet is up to date."
        : __SCARLET_REVISION__ ? `An update is available. Latest build: ${latest.slice(0, 7)}.`
          : `Latest build: ${latest.slice(0, 7)}. This build’s revision is unknown.` });
      refreshUpdateStatus();
    } catch (error) {
      setAnswer({ text: error instanceof Error ? error.message : String(error) });
    } finally {
      setChecking(false);
    }
  }

  function message() {
    if (error) return error;
    if (restarting) return "";
    if (updating) return release ? `Updating to version ${updating.revision}.` : `Updating to build ${updating.revision.slice(0, 7)}.`;
    if (checking) return "Checking for updates…";
    if (answer && !(ready && answer.found === ready)) return answer.text;
    if (ready) return release ? `Version ${ready} is ready.` : `Build ${ready.slice(0, 7)} is ready.`;
    return published ? `Scarlet ${published.version} is available.` : "";
  }

  const restartable = restarting || (!!ready && !updating);
  return <div className="about-updates" onPointerLeave={clearRefusal}>
    {restartable && <button type="button" className="btn-primary" disabled={restarting || asking}
      onClick={async () => { if (others.ready.length) await updateOthers(); await install(); }}>
      {restarting || asking ? "Restarting…" : others.ready.length === 1 ? "Update both computers" : others.ready.length ? "Update all computers" : "Restart to update"}
    </button>}
    {updating ? <button type="button" className="btn-primary" disabled>Updating {percent}%</button>
      : !restarting && <button type="button" className={restartable ? "btn-ghost" : "btn-primary"} disabled={checking} onClick={check}>Check for updates</button>}
    {restartable ? null : others.ready.length > 0 ? <button type="button" className="btn-ghost" disabled={asking} onClick={updateOthers}>
      Update {othersLabel(others.ready)}
    </button> : others.restarting.length > 0 && <button type="button" className="btn-ghost" disabled>Updating {othersLabel(others.restarting)}…</button>}
    {published && <button type="button" className="btn-ghost" onClick={() => {
      void desktop.openUrl(published.url).catch(() => setAnswer({ text: "Couldn’t open the download page. Try again." }));
    }}>Get Scarlet {published.version}</button>}
    <span role="status">{message()}</span>
  </div>;
}
