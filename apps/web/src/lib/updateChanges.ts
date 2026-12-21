import { useEffect, useState } from "react";
import { desktop } from "./desktop";

export interface PendingUpdateChanges {
  changes: string[];
  date: string | null;
}

const EMPTY: PendingUpdateChanges = { changes: [], date: null };

// What each build's changelog adds to this one's, read once per build from the updater's checkout or release manifest.
// Keep both the in-flight promise and its resolved value so reopening the menu or switching revisions never flashes empty.
// Load the bundled changelog lazily so startup and the main editor chunk stay free of full release history.
const cache = new Map<string, Promise<PendingUpdateChanges>>();
const resolved = new Map<string, PendingUpdateChanges>();

function readChanges(revision: string): Promise<PendingUpdateChanges> {
  let read = cache.get(revision);
  if (!read) {
    // Nothing read is not kept: the updater can name a build before its checkout has fetched it.
    read = desktop.updateChangelog(revision)
      .then(async text => {
        if (!text) return undefined;
        const { changesSince, parseChangelog, plainChange } = await import("./changelog");
        const days = parseChangelog(text);
        const rawChanges = changesSince(days);
        const pending = new Set(rawChanges);
        const date = days.find(day => day.changes.some(change => pending.has(change)))?.date ?? null;
        return { changes: rawChanges.map(plainChange), date };
      })
      .catch(() => undefined)
      .then(result => {
        if (result) resolved.set(revision, result);
        else cache.delete(revision);
        return result ?? EMPTY;
      });
    cache.set(revision, read);
  }
  return read;
}

/** How long a view waits before reading again a build's changelog that wasn't there yet, and how many times. */
const REREAD_MS = 15_000;
const REREADS = 8;

/** The pending build whose notes should be described in Settings › Updates and the Update Scarlet menu. */
export function pendingUpdateRevision(
  local: { updating: { revision: string } | null; ready: string | null; release?: boolean },
  others: { ready: ReadonlyArray<{ ready: string; release?: boolean }> },
): string | undefined {
  if (local.updating?.revision) return local.updating.revision;
  if (local.ready) return local.ready;
  if (typeof local.release === "boolean") {
    const matching = others.ready.find(peer => peer.release === local.release);
    if (matching) return matching.ready;
  }
  return others.ready[0]?.ready;
}

/** Lazily read and share the pending update's new changelog lines and newest date while a view is open. */
export function useUpdateChanges(revision: string | undefined): PendingUpdateChanges {
  const cached = revision ? resolved.get(revision) : undefined;
  const [found, setFound] = useState<{ revision: string; data: PendingUpdateChanges } | null>(() =>
    revision && cached ? { revision, data: cached } : null,
  );
  const [reread, setReread] = useState(0);
  useEffect(() => setReread(0), [revision]);
  useEffect(() => {
    if (!revision) {
      setFound(null);
      return;
    }
    const hit = resolved.get(revision);
    if (hit) {
      setFound({ revision, data: hit });
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void readChanges(revision).then(data => {
      if (!current) return;
      setFound({ revision, data });
      if (!cache.has(revision) && reread < REREADS) timer = setTimeout(() => setReread(n => n + 1), REREAD_MS);
    });
    return () => { current = false; clearTimeout(timer); };
  }, [revision, reread]);
  if (!revision) return EMPTY;
  if (cached) return cached;
  // Keep the previous revision's notes mounted while the replacement revision finishes loading so the panel stays open.
  return found?.data ?? EMPTY;
}
