import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { DeviceIdentity } from "@scarlet/shared";
import { clientForDevice, errorMessage, localApi } from "../../lib/client";
import { isEditableTarget } from "../../lib/hotkeys";
import { plural } from "../../lib/format";
import { Icon, Spinner } from "../ui/primitives";
import { trashChanged } from "./TrashView";

/** A project just moved to the Trash, and the computer it lives on (none: this one). */
export interface TrashedNow { id: string; name: string; device?: DeviceIdentity }

interface TrashUndoState {
  /** The last move to the Trash, while it can still be taken back from the note. */
  last: { projects: TrashedNow[]; at: number } | null;
  announce(projects: TrashedNow[]): void;
  clear(): void;
}

/** Kept outside the library page so a project trashed from inside it still offers Undo once the library opens. */
export const useTrashUndo = create<TrashUndoState>(set => ({
  last: null,
  announce: projects => set({ last: projects.length ? { projects, at: Date.now() } : null }),
  clear: () => set({ last: null }),
}));

/** Says a project went to the Trash, so the library offers to take it back. */
export const announceTrashed = (projects: TrashedNow[]) => useTrashUndo.getState().announce(projects);

const SHOW_MS = 8000;

/**
 * The note that rises at the foot of the library after a move to the Trash: what went, and Undo. It goes by itself
 * after a few seconds, waiting while the pointer or keyboard is on it; ⌘Z (Ctrl+Z) takes the move back too.
 */
export function TrashUndoNote({ onRestored }: { onRestored: () => void }) {
  const last = useTrashUndo(s => s.last);
  const clear = useTrashUndo(s => s.clear);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [held, setHeld] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => { setError(""); }, [last]);

  // Gone after a while, unless the editor is on it or it is still restoring.
  useEffect(() => {
    if (!last || held || busy || error) return;
    // Left behind while the library was closed, it doesn't come back later.
    const timer = window.setTimeout(clear, Math.max(0, SHOW_MS - (Date.now() - last.at)));
    return () => window.clearTimeout(timer);
  }, [last, held, busy, error, clear]);

  async function undo() {
    if (!last || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    const failed: TrashedNow[] = [];
    const errors: string[] = [];
    for (const p of last.projects) {
      try {
        await (p.device ? clientForDevice(p.device.id) : localApi()).restoreProject(p.id);
      } catch (e) {
        failed.push(p);
        errors.push(last.projects.length > 1 ? `${p.name}: ${errorMessage(e)}` : errorMessage(e));
      }
    }
    busyRef.current = false;
    setBusy(false);
    onRestored();
    trashChanged();
    if (failed.length) {
      useTrashUndo.setState({ last: { projects: failed, at: Date.now() } });
      setError(errors.join(" · "));
    } else clear();
  }
  const undoRef = useRef(undo);
  undoRef.current = undo;

  useEffect(() => {
    if (!last) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.shiftKey || e.altKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      if (isEditableTarget(e.target) || document.querySelector('dialog[open], [role="dialog"]')) return;
      e.preventDefault();
      void undoRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [last]);

  if (!last || (!held && !busy && !error && Date.now() - last.at >= SHOW_MS)) return null;
  const { projects } = last;
  const what = projects.length === 1 && projects[0] ? `“${projects[0].name}”` : plural(projects.length, "project");
  return (
    <div className="trash-undo-note" role="status" aria-live="polite"
      onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <span className="trash-undo-text">
        {error ? <>Couldn’t restore {what}: {error}</> : <><span className="trash-undo-name">{what}</span> moved to Trash</>}
      </span>
      <button type="button" className="trash-undo-action" disabled={busy} onClick={() => void undo()} title="Undo (⌘Z)">
        {busy ? <Spinner className="size-3" /> : error ? "Try again" : "Undo"}
      </button>
      <button type="button" className="trash-undo-close" aria-label="Dismiss" title="Dismiss" onClick={clear}>
        <Icon name="x" size={13} />
      </button>
    </div>
  );
}
