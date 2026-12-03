import { useEffect, useMemo, useState } from "react";
import { KIT_EXTENSION, withNeeded, type KitChoice, type KitChoices, type KitKind, type KitPlan, type KitPreference } from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { desktop } from "../lib/desktop";
import { useFileDropTarget } from "../lib/uiHooks";
import { useAuthStore } from "../stores/auth";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { ErrorState, Icon, InlineError, Loading, SectionTitle } from "../components/ui/primitives";
import { KitReview } from "./kits/KitReview";
import { kinds, kitItemName, preferenceNames } from "./kits/kitNames";

/** Save the way this editor edits as one file for another, or open another editor's. */
export function KitsPage() {
  const [library, setLibrary] = useState<KitChoices | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "saving" | "opening">("");
  const [done, setDone] = useState<{ text: string; path?: string } | null>(null);
  const [opened, setOpened] = useState<{ path: string; plan: KitPlan } | null>(null);
  const [name, setName] = useState(useAuthStore.getState().user?.name ?? "My kit");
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
  useEffect(() => void load(), []);

  const open = async (path: string) => {
    if (busy || opened) return;
    setError("");
    setDone(null);
    setBusy("opening");
    try {
      setOpened({ path, plan: await computerApi().inspectKit(path) });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };
  const { over: dropping, dropProps } = useFileDropTarget(paths => { if (paths[0]) void open(paths[0]); }, () => undefined,
    // The area to drop on is there once the library is.
    { ignoreChildLeave: true, enabled: !!library && !loadError });

  // What the chosen ones use goes too.
  const included = useMemo(() => withNeeded(library?.items ?? [], chosen), [library, chosen]);

  if (loadError) return <ErrorState title="Couldn’t load your library" body={loadError} onRetry={() => void load()} />;
  if (!library) return <Loading label="Loading your library…" />;

  const save = async () => {
    setError("");
    setDone(null);
    setBusy("saving");
    try {
      const kit = { name: name.trim(), items: [...included], preferences: [...preferences] };
      const choice = await desktop.chooseVideoExport(kit.name.replace(/[\\/:*?"<>|]/g, "-") + KIT_EXTENSION);
      if (!choice) return;
      const path = await desktop.finishVideoExport(choice.ticket, computerApi().kitUrl(kit));
      setDone({ text: `Saved ${path.split(/[\\/]/).at(-1)}`, path });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };
  const pick = async () => {
    const path = await desktop.pickFile("Open a kit").catch(() => null);
    if (path) await open(path);
  };
  const flip = <T,>(set: ReadonlySet<T>, item: T) => {
    const next = new Set(set);
    if (!next.delete(item)) next.add(item);
    return next;
  };

  const row = (item: KitChoice) => {
    const label = kitItemName(item);
    const usedBy = !chosen.has(item.id) && library.items.find(other => included.has(other.id) && other.uses.includes(item.id));
    const notes = [
      usedBy && `Used by ${kitItemName(usedBy)}`,
      item.fonts && included.has(item.id) && `Needs ${item.fonts.join(", ")} installed on the other computer`,
      item.localFiles && included.has(item.id) && "Mentions files on this computer, which don’t go with it",
    ].filter(Boolean);
    return (
      <li key={item.id}>
        <label className="kit-row">
          <input type="checkbox" aria-label={label} checked={included.has(item.id)} onChange={() => setChosen(flip(chosen, item.id))} />
          <span className="kit-row-words">
            <span className="kit-row-name">{label}</span>
            {item.description && <span className="kit-row-about">{item.description}</span>}
            {notes.map(note => <span key={String(note)} className="kit-row-note">{note}</span>)}
          </span>
        </label>
      </li>
    );
  };
  const group = (kind: KitKind) => {
    const items = library.items.filter(item => item.kind === kind);
    if (!items.length) return null;
    const [own, rest] = [items.filter(item => item.selected), items.filter(item => !item.selected)];
    return (
      <section key={kind} aria-label={kinds[kind].many}>
        <h3 className="kit-heading">{kinds[kind].many}<span>{items.filter(item => included.has(item.id)).length} of {items.length}</span></h3>
        <div className="card kit-list">
          {own.length > 0 && <ul>{own.map(row)}</ul>}
          {rest.length > 0 && <details open={!own.length && rest.length < 6}>
            <summary>{own.length ? `${rest.length} more` : `${rest.length} not included`}</summary>
            <ul>{rest.map(row)}</ul>
          </details>}
        </div>
      </section>
    );
  };

  return (
    <section aria-label="Kits" className={`style-guides-drop-shell ${dropping ? "is-dropping" : ""}`}>
      <div {...dropProps} className="kit-page">
        <div>
          <SectionTitle right={
            <button type="button" className="btn-ghost" disabled={!!busy} onClick={() => void pick()}>
              <Icon name="upload" size={12} /> {busy === "opening" ? "Opening…" : "Open a kit…"}
            </button>
          }>
            Share how you edit
          </SectionTitle>
          <p className="text-muted">A kit is one file with what another editor needs to edit the way you do. To use someone else’s, open it or drop it here: you see what it changes first.</p>
        </div>
        {done && <p role="status" className="kit-done"><Icon name="check" size={13} /> {done.text}
          {done.path && <button type="button" className="btn-quiet" onClick={() => void desktop.revealPath(done.path!).catch(e => setError(errorMessage(e)))}>Show file</button>}</p>}
        {(Object.keys(kinds) as KitKind[]).map(group)}
        {library.preferences.length > 0 && (
          <section aria-label="Preferences">
            <h3 className="kit-heading">Preferences</h3>
            <div className="card kit-list"><ul>
              {library.preferences.map(({ key }) => (
                <li key={key}>
                  <label className="kit-row">
                    <input type="checkbox" aria-label={preferenceNames[key]} checked={preferences.has(key)} onChange={() => setPreferences(flip(preferences, key))} />
                    <span className="kit-row-words"><span className="kit-row-name">{preferenceNames[key]}</span></span>
                  </label>
                </li>
              ))}
            </ul></div>
          </section>
        )}
        <div className="kit-save">
          <label htmlFor="kit-name">Name</label>
          <input id="kit-name" className="field" maxLength={60} value={name} onChange={e => setName(e.target.value)} />
          <button type="button" className="btn-primary" disabled={!!busy || !name.trim() || (!included.size && !preferences.size)} onClick={() => void save()}>
            {busy === "saving" ? "Saving…" : "Save kit…"}
          </button>
        </div>
        <InlineError>{error}</InlineError>
      </div>
      {opened && <KitReview {...opened} onClose={() => setOpened(null)} onDone={({ added, updated }) => {
        setOpened(null);
        setDone({ text: `“${opened.plan.name}” is in: ${added} added, ${updated} updated` });
        void load();
        void useSkillsStore.getState().load();
        void useStyleGuidesStore.getState().load();
      }} />}
    </section>
  );
}

