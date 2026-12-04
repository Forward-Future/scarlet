import { useEffect, useState } from "react";
import type { useAppUpdate } from "./appUpdate";
import { desktop } from "./desktop";
import { checkPublishedUpdate, usePublishedUpdate } from "./publishedUpdate";
import { refreshUpdateStatus, updateSource } from "./updateStatus";

/** A manual check always runs on this computer, even when another computer has an update ready. */
export function useLocalUpdateCheck({ ready, restarting, error, release, updating }: ReturnType<typeof useAppUpdate>) {
  const published = usePublishedUpdate();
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

  function download() {
    if (published) void desktop.openUrl(published.url).catch(() => setAnswer({ text: "Couldn’t open the download page. Try again." }));
  }

  return { checking, check, message: message(), published, download };
}
