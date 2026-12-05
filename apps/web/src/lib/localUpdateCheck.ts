import { useEffect, useState } from "react";
import type { useAppUpdate } from "./appUpdate";
import { desktop } from "./desktop";
import { checkPublishedUpdate, usePublishedUpdate } from "./publishedUpdate";
import { refreshUpdateStatus, updateSource } from "./updateStatus";

export type UpdateStatusText = string | { readyVersion: string | null };

/** A manual check always runs on this computer, even when another computer has an update ready. */
export function useLocalUpdateCheck({ ready, restarting, error, release, updating }: ReturnType<typeof useAppUpdate>) {
  const published = usePublishedUpdate();
  const [checking, setChecking] = useState(false);
  // What a check answered, and the build it found, if any.
  const [answer, setAnswer] = useState<{ text: string; found?: string | null; failed?: boolean } | null>(null);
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
      if (!__SCARLET_REVISION__) setAnswer({ text: "Couldn’t identify the installed version.", failed: true });
      else if (latest === __SCARLET_REVISION__) setAnswer({ text: "Scarlet is up to date." });
      else setAnswer({ found: latest, text: "An update is available." });
      refreshUpdateStatus();
    } catch (error) {
      setAnswer({ text: error instanceof Error ? error.message : String(error), failed: true });
    } finally {
      setChecking(false);
    }
  }

  function status(): UpdateStatusText {
    if (error) return error;
    if (restarting) return "";
    if (updating) return release ? `Updating to version ${updating.revision}.` : "Preparing update…";
    if (checking) return "Checking for updates…";
    if (answer && !(ready && answer.found === ready)) return answer.text;
    if (ready) return { readyVersion: release ? ready : null };
    return published ? "Available to download" : "";
  }

  function download() {
    if (published) void desktop.openUrl(published.url).catch(() => setAnswer({ text: "Couldn’t open the download page. Try again.", failed: true }));
  }

  const waiting = !!answer?.found && !ready && !!updateSource();
  const failed = !!answer?.failed && !(ready && answer.found === ready);
  return { checking, check, waiting, failed, status: status(), published, download };
}
