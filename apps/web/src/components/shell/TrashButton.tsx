import { useEffect, useRef, useState } from "react";
import type { DeviceIdentity, TrashedProject } from "@scarlet/shared";
import { clientForDevice, errorMessage, localApi } from "../../lib/client";
import { trashedLine } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import { desktop } from "../../lib/desktop";
import { freedSpace, invalidateStorageScan } from "../../lib/storage";
import { ConfirmDialog, DotList, Icon, Modal, Spinner, InlineError } from "../ui/primitives";

/** A project in the Trash, and the computer whose Trash it is in (none: this one). */
type TrashItem = TrashedProject & { device?: DeviceIdentity };
const trashKey = (p: TrashItem) => `${p.device?.id ?? ""}/${p.id}`;
const clientFor = (p: TrashItem) => p.device ? clientForDevice(p.device.id) : localApi();

const TRASH_CHANGED = "scarlet:trash";
/**
 * A project went to the Trash or came out of it. The library's count can't say so at once for a project on another
 * computer, whose list here is a copy read again every few seconds, so the Trash is read again now.
 */
export const trashChanged = () => window.dispatchEvent(new Event(TRASH_CHANGED));

/**
 * Deleted projects stay here for 30 days and can be restored with everything in them. A project lives on one of the
 * editor's computers and goes to that computer's Trash, wherever it was deleted from, so with linked computers the
 * Trash is read from each: `others` are the ones online, `here` names this one beside them.
 */
export function TrashButton({ here, others = [], libraryCount = 0, onChange }: {
  here?: DeviceIdentity; others?: DeviceIdentity[]; libraryCount?: number; onChange?: () => void;
} = {}) {
  const projectCount = useProjectStore(s => s.list.length);
  const loadList = useProjectStore((s) => s.loadList);
  const [error, setError] = useState("");
  const [items, setItems] = useState<TrashItem[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [freed, setFreed] = useState("");

  // Moving several projects to Trash reads it again after each one, and the answers can come back in any order. Only
  // the newest read may set the list: an older one, finished last, used to leave out the projects moved after it.
  // A computer whose Trash couldn't be read this time keeps what it last said, so its projects don't blink out.
  const latest = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const othersKey = others.map(d => d.id).join();
  const refresh = () => {
    const read = ++latest.current;
    const computers: Array<DeviceIdentity | undefined> = [undefined, ...others];
    return Promise.all(computers.map(device =>
      (device ? clientForDevice(device.id) : localApi()).trash()
        .then(r => r.projects.map(p => ({ ...p, ...(device && { device }) })))
        .catch(() => itemsRef.current.filter(p => p.device?.id === device?.id)),
    )).then(lists => {
      if (read !== latest.current) return;
      setItems(lists.flat().sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)));
    });
  };
  // A project trashed on another computer leaves that computer's list, not this one's: the library's count of every
  // computer's projects says when to read the Trash again.
  useEffect(() => {
    void refresh();
  }, [projectCount, libraryCount, othersKey]);
  const reread = useRef(refresh);
  reread.current = refresh;
  useEffect(() => {
    const changed = () => void reread.current();
    window.addEventListener(TRASH_CHANGED, changed);
    return () => window.removeEventListener(TRASH_CHANGED, changed);
  }, []);

  // Measured while the Trash is open, so the confirmation can say what emptying it frees. Only this computer's
  // folders can be measured here: with another computer's projects in the Trash, it doesn't guess.
  const trashed = items.map((p) => `${trashKey(p)} ${p.deletedAt}`).join();
  useEffect(() => {
    setFreed("");
    if (!open || !items.length || items.some(p => p.device)) return;
    let stale = false;
    desktop
      .measureProjectStorage(items.map(({ id, deletedAt }) => ({ id, deletedAt, segments: [] })))
      .then((sizes) => {
        if (!stale) setFreed(freedSpace(Object.values(sizes)));
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [open, trashed]);

  if (!items.length) return null;

  return (
    <>
      <button className="btn-quiet" onClick={() => { setError(""); setOpen(true); void refresh(); }}>
        <Icon name="trash" size={14} /> Trash ({items.length})
      </button>
      <Modal
        open={open && !emptying}
        onClose={() => setOpen(false)}
        title="Trash"
        // The keyboard starts on the dialog: on the first Restore, Enter would put back a project nobody picked.
        focusSelf
        footer={
          <button className="btn-ghost" disabled={busy !== null} onClick={() => { setError(""); setEmptying(true); }}>
            Empty Trash
          </button>
        }
      >
        <ul className="divide-y divide-line">
          {items.map((p) => (
            <li key={trashKey(p)} className="py-2.5 flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="truncate">{p.name}</div>
                <div className="text-[11px] text-dim">
                  <DotList items={[
                    ...trashedLine(p.deletedAt, p.purgeAt).split(" · "),
                    here && <span key="device" className="whitespace-normal [overflow-wrap:anywhere]">{(p.device ?? here).name}</span>,
                  ]} />
                </div>
              </div>
              <button
                className="btn-ghost"
                // One restore at a time: a second one's spinner would stop when the first finished.
                disabled={busy !== null}
                onClick={async () => {
                  setError("");
                  setBusy(trashKey(p));
                  try {
                    await clientFor(p).restoreProject(p.id);
                    onChange?.();
                    await Promise.all([refresh(), loadList()]);
                    if (items.length <= 1) setOpen(false);
                  } catch (e) {
                    setError(errorMessage(e));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === trashKey(p) && <Spinner className="size-3" />} Restore
              </button>
            </li>
          ))}
        </ul>
        <InlineError>{error}</InlineError>
      </Modal>
      {/* The engine refuses the whole selection if a project was restored or is busy, so nothing is half-deleted. */}
      <ConfirmDialog
        open={open && emptying}
        danger
        onClose={() => setEmptying(false)}
        title="Empty Trash?"
        body={`Permanently delete ${items.map((p) => p.name).join(", ")}, with ${items.length === 1 ? "its" : "their"} edits and imported media? This ${freed ? `frees ${freed} and ` : ""}cannot be undone.`}
        confirmLabel="Delete permanently"
        onConfirm={async () => {
          try {
            // Each computer empties its own Trash. One that fails says so; the others are emptied all the same.
            const byComputer = new Map<string, TrashItem[]>();
            for (const p of items) byComputer.set(p.device?.id ?? "", [...(byComputer.get(p.device?.id ?? "") ?? []), p]);
            const results = await Promise.allSettled([...byComputer.values()].map(list =>
              clientFor(list[0]!).cleanStorage({ kind: "trash", projects: list.map(({ id, deletedAt }) => ({ id, deletedAt })) })));
            const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
            if (failed) throw failed.reason;
            setOpen(false);
          } finally {
            invalidateStorageScan();
            await refresh();
          }
        }}
      />
    </>
  );
}
