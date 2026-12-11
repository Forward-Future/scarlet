import { trackSave } from "../../lib/pendingSaves";
import { useEffect, useRef, useState } from "react";
import type { KitImport, KitImportItem, KitPreference } from "@scarlet/shared";
import { ConfirmDialog, Icon, InlineError } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { plural } from "../../lib/format";
import { kinds, kitItemName, preferenceNames } from "./kitNames";

const retiredPreferenceNames: Record<string, string> = {
  cutsAsItGoes: "Show a pass’s cuts as it goes",
};
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const label = ({ kind, name }: KitImportItem) => kind === "preference"
  ? preferenceNames[name as KitPreference] ?? retiredPreferenceNames[name] ?? name
  : kitItemName({ kind, name });
const effect = (item: KitImportItem) => item.action === "added"
  ? `Remove ${label(item)}`
  : `Restore the previous ${item.kind === "preference" ? "setting for" : "version of"} ${label(item)}`;

export function ImportHistory({ onChanged }: { onChanged(): void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [imports, setImports] = useState<KitImport[]>();
  const [open, setOpen] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = async (first: boolean) => {
    setError("");
    try {
      const result = await computerApi().kitHistory();
      setImports(result.imports);
      if (first) setOpen(result.imports[0]?.id);
    } catch (e) {
      setImports(undefined);
      setError(errorMessage(e));
    }
  };
  useEffect(() => { void load(true); }, []);
  const ready = !!imports || !!error;
  useEffect(() => {
    // History opens at the foot of General. Bring the new rows into view without hiding the heading.
    if (ready) panel.current?.closest("#import-export")?.scrollIntoView({ block: "start" });
  }, [ready]);

  const undo = async (id: string, items: string[]) => {
    setNotice("");
    try {
      const result = await trackSave(computerApi().undoKitImport(id, { items }));
      setImports(result.imports);
      setNotice(`Undid ${plural(items.length, "change")}.`);
      onChanged();
    } catch (e) {
      // An item may have changed since the list opened. Show its current state before another attempt.
      await load(false);
      setNotice(errorMessage(e));
    }
  };

  return (
    <div ref={panel} className="import-history">
      {error && <><InlineError>{error}</InlineError><button className="btn-quiet" onClick={() => void load(true)}>Try again</button></>}
      {!error && !imports && <p role="status">Loading import history…</p>}
      {imports && <p className="text-muted">{imports.length
        ? "Choose changes to undo. Scarlet keeps anything you’ve edited since."
        : "New imports on this computer will appear here. Earlier imports can’t be undone here."}</p>}
      {notice && <p role="status">{notice}</p>}
      {imports?.map(entry => (
        <section key={entry.id} className="import-entry">
          <button type="button" className="import-entry-heading" aria-expanded={entry.id === open}
            onClick={() => { setOpen(entry.id === open ? undefined : entry.id); setNotice(""); }}>
            <Icon name={entry.id === open ? "down" : "chevron"} size={13} />
            <span>{entry.name}</span>
            <time dateTime={entry.createdAt}>{date.format(new Date(entry.createdAt))}</time>
            <span>{entry.items.every(i => i.state === "undone") ? "Undone" : plural(entry.items.length, "change")}</span>
          </button>
          {entry.id === open && <Changes entry={entry} onUndo={items => undo(entry.id, items)} />}
        </section>
      ))}
    </div>
  );
}

function Changes({ entry, onUndo }: { entry: KitImport; onUndo(items: string[]): Promise<void> }) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const available = entry.items.filter(item => item.state === "available");
  const selected = available.filter(item => checked.has(item.id));
  const all = selected.length === available.length;
  const names = new Map(entry.items.map(item => [item.id, label(item)]));
  const missing = (item: KitImportItem) => checked.has(item.id)
    ? (item.requires ?? []).filter(id => !checked.has(id)).map(id => names.get(id) ?? id)
    : [];
  return (
    <div className="import-changes">
      <ul className="kit-list">
        {entry.items.map(item => {
          const needed = missing(item);
          return (
            <li key={item.id}>
              <label className="kit-row">
                <input type="checkbox" aria-label={effect(item)} disabled={item.state !== "available"}
                  checked={item.state === "available" && checked.has(item.id)}
                  onChange={e => {
                    const next = new Set(checked);
                    if (e.target.checked) next.add(item.id);
                    else next.delete(item.id);
                    setChecked(next);
                  }} />
                <span className="kit-row-words">
                  <span className="kit-row-name">{label(item)}</span>
                  <span className="text-muted">{item.kind === "preference" ? "Preference" : kinds[item.kind].one} · {item.action === "added" ? "Added" : "Updated"}</span>
                  {needed.length > 0 && <span className="kit-row-note">Also select {needed.join(", ")} to undo this change.</span>}
                </span>
                {item.state !== "available" && <span className="import-kept">{item.state === "undone" ? "Undone" : item.reason ?? "Kept"}</span>}
              </label>
            </li>
          );
        })}
      </ul>
      {available.length > 0 && <div className="import-actions">
        <button className="btn-quiet" onClick={() => setChecked(new Set(all ? [] : available.map(i => i.id)))}>{all ? "Clear selection" : "Select all"}</button>
        <button className="btn-ghost" disabled={!selected.length || selected.some(item => missing(item).length > 0)}
          onClick={() => setConfirm(true)}>Undo selected…</button>
      </div>}
      <ConfirmDialog open={confirm} danger onClose={() => setConfirm(false)} title={`Undo ${plural(selected.length, "change")} from “${entry.name}”?`}
        body={<ul className="import-confirm">{selected.map(item => <li key={item.id}>{effect(item)}</li>)}</ul>}
        confirmLabel="Undo changes" onConfirm={async () => {
          await onUndo(selected.map(item => item.id));
          setChecked(new Set());
        }} />
    </div>
  );
}
