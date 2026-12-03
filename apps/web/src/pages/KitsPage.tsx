import { useEffect, useMemo, useState } from "react";
import { KIT_EXTENSION, withNeeded, type KitChoice, type KitChoices, type KitPlan, type KitPreference, type ProjectSummary } from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { desktop } from "../lib/desktop";
import { plural } from "../lib/format";
import { useFileDropTarget } from "../lib/uiHooks";
import { useAuthStore } from "../stores/auth";
import { useLutsStore } from "../stores/luts";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { ErrorState, Icon, InlineError, Loading } from "../components/ui/primitives";
import { KitPicture } from "./kits/KitPicture";
import { KitReview } from "./kits/KitReview";
import { kitItemName, preferenceNames } from "./kits/kitNames";

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!;

const flip = <T,>(set: ReadonlySet<T>, item: T) => {
  const next = new Set(set);
  if (!next.delete(item)) next.add(item);
  return next;
};
const list = new Intl.ListFormat("en-GB");

/** One thing that can go in the kit. `note`: why it goes though the editor didn't choose it. */
interface Row { id: string; label: string; about?: string; note?: string; on: boolean; flip(): void }

/** Save the way this editor edits as one file for another, or open another editor's. */
export function KitsPage() {
  const [library, setLibrary] = useState<KitChoices | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "open">("");
  // How the last save or open went.
  const [said, setSaid] = useState<{ error?: string; done?: string; path?: string } | null>(null);
  const [changing, setChanging] = useState(false);
  const [opened, setOpened] = useState<{ path: string; plan: KitPlan } | null>(null);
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

  const open = async (path: string) => {
    if (busy || opened) return;
    setSaid(null);
    setBusy("open");
    try {
      setOpened({ path, plan: await computerApi().inspectKit(path) });
    } catch (e) {
      setSaid({ error: errorMessage(e) });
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
    setSaid(null);
    setBusy("save");
    try {
      const choice = await desktop.chooseVideoExport((useAuthStore.getState().user?.name ?? "My kit").replace(/[\\/:*?"<>|]/g, "-") + KIT_EXTENSION);
      if (!choice) return;
      // The kit goes by the name its file was given.
      const name = fileName(choice.path).replace(/\.[^.]*$/, "").trim().slice(0, 60) || "Kit";
      const path = await desktop.finishVideoExport(choice.ticket, computerApi().kitUrl({ name, items: [...included], preferences: [...preferences] }));
      setSaid({ done: `Saved ${fileName(path)}`, path });
    } catch (e) {
      setSaid({ error: errorMessage(e) });
    } finally {
      setBusy("");
    }
  };
  const pick = async () => {
    const path = await desktop.pickFile("Open a kit").catch(() => null);
    if (path) await open(path);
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
    <section aria-label="Kits" className={`style-guides-drop-shell ${dropping ? "is-dropping" : ""}`}>
      <div {...dropProps} className="kit-page">
        <section className="card" aria-labelledby="kit-yours">
          {looks.some(item => included.has(item.id)) && <div className="kit-looks">
            {looks.filter(item => included.has(item.id)).map(item => <div key={item.id} className="kit-picture" title={kitItemName(item)}><KitPicture item={item} footage={footage} /></div>)}
          </div>}
          <header className="kit-head">
            <div>
              <h2 id="kit-yours">How you edit, in one file</h2>
              <p>{summary || "Nothing chosen"} <button type="button" className="btn-quiet" aria-expanded={changing} onClick={() => setChanging(!changing)}>{changing ? "Done" : "Change"}</button></p>
            </div>
            <button type="button" className="btn-primary" disabled={!!busy || !summary} onClick={() => void save()}>
              {busy === "save" ? "Saving…" : "Save kit…"}
            </button>
          </header>
          {changing && <div className="kit-choices">
            {groups.map(([kind, rows]) => rows.length > 0 && <ul key={kind} aria-label={`${kind}s`}>
              {rows.map(r => (
                <li key={r.id}>
                  <label>
                    <input type="checkbox" aria-label={r.label} checked={r.on} onChange={r.flip} />
                    <span>{r.label}</span>
                    <span className="kit-about">{r.note ?? r.about}</span>
                  </label>
                </li>
              ))}
            </ul>)}
          </div>}
        </section>
        {said?.error && <InlineError>{said.error}</InlineError>}
        {said?.done && <p role="status" className="kit-said">
          <Icon name="check" size={13} /> {said.done}{said.path && left && `, without ${left}`}
          {said.path && <button type="button" className="btn-quiet" onClick={() => void desktop.revealPath(said.path!).catch(e => setSaid({ error: errorMessage(e) }))}>Show file</button>}
        </p>}
        <p className="kit-theirs">Got someone else’s kit? <button type="button" className="btn-quiet" disabled={!!busy} onClick={() => void pick()}>{busy === "open" ? "Opening…" : "Open it…"}</button></p>
      </div>
      {opened && <KitReview {...opened} onClose={() => setOpened(null)} onDone={({ added, updated }) => {
        setOpened(null);
        setSaid({ done: `“${opened.plan.name}” is in: ${added} added, ${updated} updated` });
        void load();
        void useSkillsStore.getState().load();
        loadLooks();
      }} />}
    </section>
  );
}
