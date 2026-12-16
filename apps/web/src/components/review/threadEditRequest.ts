import { useMemo } from "react";
import type { EditRef, Thread } from "@scarlet/shared";
import { api } from "../../lib/client";
import { usePlayerStore } from "../../stores/player";
import { useShownCutStore } from "../../stores/shownCut";

/** Names one read of a request's edits on one working cut. Reads under the same name share one request. */
export function threadEditKey(projectId: string, head: string | null, thread?: Thread) {
  // A review flag can change the edit list without changing the working cut or saving a new version.
  const changeKey = (change: Thread["changes"][number]) => [change.id, change.state, change.appliedVersion, change.toVersion, change.flags];
  return JSON.stringify([projectId, head, thread?.id, thread?.changes.map(changeKey), thread?.flagged?.map(changeKey)]);
}

export function useThreadEditKey(projectId: string, head: string | null, thread?: Thread) {
  return useMemo(() => threadEditKey(projectId, head, thread), [projectId, head, thread?.id, thread?.changes, thread?.flagged]); // eslint-disable-line react-hooks/exhaustive-deps
}

type Read = ReturnType<typeof api.threadEdits>;
const pending = new Map<string, Read>();
/** A list's read that is out, and the one behind it, shared by every name asked for meanwhile. */
interface Line { over: Promise<void>; next?: Read }
const lines = new Map<string, Line>();
/** A read stuck on a computer that went to sleep holds the one behind it no longer than this. */
const PATIENCE_MS = 15_000;

function send(list: string, ask: () => Read): Read {
  const read = ask();
  const over = new Promise<void>(resolve => {
    const timer = setTimeout(resolve, PATIENCE_MS);
    const done = () => { clearTimeout(timer); resolve(); };
    read.then(done, done);
  });
  const line: Line = { over };
  lines.set(list, line);
  void over.then(() => { if (!line.next) lines.delete(list); });
  return read;
}

/**
 * The chat and timeline read the same engine projection. A later visit revalidates it.
 *
 * One read of a list goes out at a time, and one more follows for whatever changed meanwhile. A saved edit renames its
 * request's list three times within a tenth of a second (the change, its approval, the new working cut), and WebKit
 * sends identical reads side by side: the engine worked out the same list three times over on its one thread, and
 * half of the window's connections waited with it.
 */
export function requestThreadEdits(key: string, projectId: string, threadId: string, before?: EditRef) {
  const existing = pending.get(key);
  if (existing) return existing;
  // While the video plays, the cut on screen can stay behind the engine's, which answers for its newest. A read for a
  // cut that has just come up goes out at once then: one that waited could be answered for a cut that isn't shown yet.
  const shown = usePlayerStore.getState().playing ? useShownCutStore.getState().head : null;
  const list = JSON.stringify([projectId, threadId, before?.changeId, before?.spot, shown]);
  const ask = () => api.threadEdits(projectId, threadId, before ?? "list");
  const line = lines.get(list);
  const read = line ? line.next ??= line.over.then(() => send(list, ask)) : send(list, ask);
  pending.set(key, read);
  // Keep listeners on the original resolution so revised markers arrive with the timeline that plays them.
  const clear = () => pending.delete(key);
  void read.then(clear, clear);
  return read;
}
