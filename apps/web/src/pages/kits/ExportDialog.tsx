import { useEffect, useMemo, useState } from "react";
import { KIT_EXTENSION, withNeeded, type KitChoice, type KitChoices, type KitPreference, type ProjectSummary } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop } from "../../lib/desktop";
import { plural } from "../../lib/format";
import { useAuthStore } from "../../stores/auth";
import { useLutsStore } from "../../stores/luts";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { ErrorState, InlineError, Loading, Modal } from "../../components/ui/primitives";
import { KitPicture } from "./KitPicture";
import { kitItemName, preferenceNames } from "./kitNames";

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!;

const flip = <T,>(set: ReadonlySet<T>, item: T) => {
  const next = new Set(set);
  if (!next.delete(item)) next.add(item);
  return next;
};
const list = new Intl.ListFormat("en-GB");

/** One thing that can go in the kit. `note`: why it goes though the editor didn't choose it. */
interface Row { id: string; label: string; about?: string; note?: string; on: boolean; flip(): void }

export function ExportDialog({ onClose, onSaved }: { onClose(): void; onSaved(path: string, left: string): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [library, setLibrary] = useState<KitChoices | null>(null);
  const [loadError, setLoadError] = useState("");
  const [footage, setFootage] = useState<ProjectSummary["poster"]>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [preferences, setPreferences] = useState<ReadonlySet<KitPreference>>(new Set());

  const load = async () => {
    setLoadError("");
    try {
      const next = await computerApi().kitChoices();
      setLibrary(next);
      setChosen(new Set(next.items.filter(i => i.selected).map(i => i.id)));
      setPreferences(new Set(next.preferences.filter(p => p.selected).map(p => p.key)));
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  };
  // What the looks are like is drawn from these.
  const loadLooks = () => {
    void useStyleGuidesStore.getState().load();
    void useLutsStore.getState().load();
  };
  useEffect(() => {
    void load();
    loadLooks();
    void computerApi().projects().then(({ projects }) => setFootage(projects.find(p => p.poster)?.poster), () => undefined);
  }, []);

  // What the chosen ones use goes too.
  const included = useMemo(() => withNeeded(library?.items ?? [], chosen), [library, chosen]);

  const close = () => { if (!busy) onClose(); };
  if (!library) return <Modal open title="Export" onClose={close} width={680}>
    {loadError ? <ErrorState title="Couldn’t load your library" body={loadError} onRetry={() => void load()} /> : <Loading label="Loading your library…" />}
  </Modal>;

  const save = async () => {
    setError("");
    setBusy(true);
    try {
      const choice = await desktop.chooseVideoExport((useAuthStore.getState().user?.name ?? "My settings").replace(/[\\/:*?"<>|]/g, "-") + KIT_EXTENSION);
      if (!choice) return;
      // The kit goes by the name its file was given.
      const name = fileName(choice.path).replace(/\.[^.]*$/, "").trim().slice(0, 60) || "Kit";
      const path = await desktop.finishVideoExport(choice.ticket, computerApi().kitUrl({ name, items: [...included], preferences: [...preferences] }));
      onSaved(path, left);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const row = (item: KitChoice): Row => {
    const usedBy = !chosen.has(item.id) && library.items.find(other => included.has(other.id) && other.uses.includes(item.id));
    return { id: item.id, label: kitItemName(item), about: item.description, note: usedBy ? `Used by ${kitItemName(usedBy)}` : undefined,
      on: included.has(item.id), flip: () => setChosen(flip(chosen, item.id)) };
  };
  const looks = (["style", "transition", "lut"] as const).flatMap(kind => library.items.filter(item => item.kind === kind));
  const groups: Array<[string, Row[]]> = [
    ["look", looks.map(row)],
    ["skill", library.items.filter(item => item.kind === "skill").sort((a, b) => Number(b.selected) - Number(a.selected)).map(row)],
    ["preference", library.preferences.map(({ key }) => ({ id: key, label: preferenceNames[key], on: preferences.has(key), flip: () => setPreferences(flip(preferences, key)) }))],
  ];
  const summary = list.format(groups.map(([kind, rows]) => [kind, rows.filter(r => r.on).length] as const).filter(([, n]) => n).map(([kind, n]) => plural(n, kind)));

  const going = library.items.filter(item => included.has(item.id));
  const fonts = [...new Set(going.flatMap(item => item.fonts ?? []))];
  const local = going.filter(item => item.localFiles).map(kitItemName);
  const left = [
    fonts.length && `the ${fonts.join(", ")} font${fonts.length === 1 ? "" : "s"}`,
    local.length && `files on this computer that ${local.join(", ")} mention${local.length === 1 ? "s" : ""}`,
  ].filter(Boolean).join(", and ");

  return (
    <Modal open focusSelf title="Choose what to export" onClose={close} width={680} footer={<>
      <button type="button" className="btn-ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn-primary" disabled={busy || !summary} onClick={() => void save()}>
        {busy ? "Saving…" : "Save file…"}
      </button>
    </>}>
      <div className="kit-page">
        {looks.some(item => included.has(item.id)) && <div className="kit-looks">
          {looks.filter(item => included.has(item.id)).map(item => <div key={item.id} className="kit-picture" title={kitItemName(item)}><KitPicture item={item} footage={footage} /></div>)}
        </div>}
        <p className="text-muted">{summary || "Nothing chosen"}</p>
        <div className="kit-choices">
          {groups.map(([kind, rows]) => rows.length > 0 && <ul key={kind} aria-label={kind + "s"}>
            {rows.map(r => (
              <li key={r.id}>
                <label>
                  <input type="checkbox" aria-label={r.label} checked={r.on} disabled={busy} onChange={r.flip} />
                  <span title={r.label}>{r.label}</span>
                  <span className="kit-about" title={r.note ?? r.about}>{r.note ?? r.about}</span>
                </label>
              </li>
            ))}
          </ul>)}
        </div>
        <InlineError>{error}</InlineError>
      </div>
    </Modal>
  );
}
