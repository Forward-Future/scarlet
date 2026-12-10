import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { KIT_EXTENSION, withNeeded, type KitChoice, type KitChoices, type KitPreference, type ProjectSummary } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop } from "../../lib/desktop";
import { plural } from "../../lib/format";
import { useAuthStore } from "../../stores/auth";
import { useLutsStore } from "../../stores/luts";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { ErrorState, Icon, InlineError, Loading, Modal } from "../../components/ui/primitives";
import { KitPicture } from "./KitPicture";
import { kitItemName, preferenceNames } from "./kitNames";

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!;

const flip = <T,>(set: ReadonlySet<T>, item: T) => {
  const next = new Set(set);
  if (!next.delete(item)) next.add(item);
  return next;
};
const list = new Intl.ListFormat("en-GB");

function AutomaticSkills({ skills, usedBy }: { skills: KitChoice[]; usedBy(items: KitChoice[]): string }) {
  const [open, setOpen] = useState(false);
  const label = `${skills.length} included automatically`;
  const note = usedBy(skills);
  return <div className="kit-auto">
    <button type="button" className="kit-toggle" aria-expanded={open} aria-label={label} aria-description={note} onClick={() => setOpen(!open)}>
      <Icon name={open ? "down" : "chevron"} size={13} />{label}
      <span className="kit-about" title={note}>{note}</span>
    </button>
    {open && <ul aria-label="Automatically included skills" style={{ gridTemplateRows: `repeat(${Math.ceil(skills.length / 2)}, auto)` }}>
      {skills.map(skill => <li key={skill.id} title={`${kitItemName(skill)} · ${usedBy([skill])}`}>
        <Icon name="check" size={13} /><span>{kitItemName(skill)}</span>
      </li>)}
    </ul>}
  </div>;
}

export function ExportDialog({ onClose, onSaved }: { onClose(): void; onSaved(path: string, left: string): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [library, setLibrary] = useState<KitChoices | null>(null);
  const [loadError, setLoadError] = useState("");
  const [footage, setFootage] = useState<ProjectSummary["poster"]>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [preferences, setPreferences] = useState<ReadonlySet<KitPreference>>(new Set());

  const [showLooks, setShowLooks] = useState(false);
  const [showUnselected, setShowUnselected] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const moved = useRef<string | null>(null);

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

  // A keyboard toggle can move its row into a different list, possibly a folded one.
  useLayoutEffect(() => {
    const id = moved.current;
    if (!id || !panel.current) return;
    moved.current = null;
    const control = [...panel.current.querySelectorAll<HTMLInputElement>("input[data-item]")].find(input => input.dataset.item === id);
    const group = included.has(id) ? ".kit-auto button" : ".kit-unselected";
    (control ?? panel.current.querySelector<HTMLButtonElement>(group))?.focus();
  }, [included]);

  const close = () => { if (!busy) onClose(); };
  if (!library) return <Modal open title="Export" onClose={close} width={662}>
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
      const path = await desktop.finishVideoExport(choice.ticket, computerApi().kitUrl({ name, items: [...included], preferences: exportedPreferences }));
      onSaved(path, left);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const going = library.items.filter(item => included.has(item.id));
  const looks = (["style", "transition", "lut"] as const).flatMap(kind => library.items.filter(item => item.kind === kind));
  const previews = looks.filter(item => included.has(item.id));
  const single = previews.length === 1 ? previews[0] : undefined;
  const skills = library.items.filter(item => item.kind === "skill");
  const picked = skills.filter(s => chosen.has(s.id)).sort((a, b) => b.uses.length - a.uses.length);
  const automatic = skills.filter(s => included.has(s.id) && !chosen.has(s.id));
  const unselected = skills.filter(s => !included.has(s.id));
  const skillCount = picked.length + automatic.length;
  const defaultStyle = looks.find(item => item.id === library.defaultStyle);
  const hasDefault = !defaultStyle || included.has(defaultStyle.id);
  const exportedPreferences = [...preferences].filter(key => key !== "defaultStyle" || hasDefault);
  const mainPreference = library.preferences.find(p => p.key === "defaultStyle") ?? library.preferences.find(p => p.selected) ?? library.preferences[0];
  const summary = list.format([
    previews.length && plural(previews.length, "look"),
    skillCount && plural(skillCount, "skill"),
    exportedPreferences.length && plural(exportedPreferences.length, "preference"),
  ].filter((part): part is string => !!part));

  // Explain the group by what calls into it, without listing calls between its own members.
  const callers = new Map<string, KitChoice[]>();
  for (const item of going) {
    for (const id of item.uses) {
      const users = callers.get(id);
      if (users) users.push(item);
      else callers.set(id, [item]);
    }
  }
  const usedBy = (items: KitChoice[]) => {
    const group = new Set(items);
    const parents = new Set(items.flatMap(item => callers.get(item.id) ?? []).filter(parent => !group.has(parent)));
    return parents.size ? `Used by ${list.format([...parents].map(kitItemName))}` : "";
  };
  const lookNote = single && (usedBy([single]) || single.description);
  const choice = (item: KitChoice) => {
    const name = kitItemName(item);
    const required = included.has(item.id) && !chosen.has(item.id);
    const about = required ? usedBy([item]) : item.description;
    return <li key={item.id}>
      <label className="kit-choice">
        <input type="checkbox" data-item={item.id} aria-label={name} checked={included.has(item.id)} disabled={busy || required}
          onChange={e => {
            if (item.kind === "skill" && e.currentTarget === document.activeElement) moved.current = item.id;
            setChosen(flip(chosen, item.id));
          }} />
        <span title={name}>{name}</span>
        <span className="kit-about" title={about}>{about}</span>
      </label>
    </li>;
  };
  const preference = (key: KitPreference) => {
    const unavailable = key === "defaultStyle" && !hasDefault;
    return <label key={key} className="kit-choice">
      <input type="checkbox" aria-label={preferenceNames[key]} checked={exportedPreferences.includes(key)} disabled={busy || unavailable}
        onChange={() => setPreferences(flip(preferences, key))} />
      <span>{preferenceNames[key]}</span>
      {key === "defaultStyle" && defaultStyle && <span className="kit-about" title={kitItemName(defaultStyle)}>
        {unavailable ? "Include " : ""}{kitItemName(defaultStyle)}
      </span>}
    </label>;
  };
  const fonts = [...new Set(going.flatMap(item => item.fonts ?? []))];
  const local = going.filter(item => item.localFiles).map(kitItemName);
  const left = [
    fonts.length && `the ${fonts.join(", ")} font${fonts.length === 1 ? "" : "s"}`,
    local.length && `files on this computer that ${local.join(", ")} mention${local.length === 1 ? "s" : ""}`,
  ].filter(Boolean).join(", and ");

  return (
    <Modal open focusSelf title="Choose what to export" onClose={close} width={662} footer={<>
      <span className="kit-summary" role="status">{summary || "Nothing chosen"}</span>
      <button type="button" className="btn-ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn-primary" disabled={busy || !summary} onClick={() => void save()}>
        {busy ? "Saving…" : "Save file…"}
      </button>
    </>}>
      <div className="kit-export" ref={panel}>
        {looks.length > 0 && <section aria-label="Looks">
          <div className="kit-line">
            <div className="kit-looks">
              {previews.map(item => <div key={item.id} className="kit-picture" title={kitItemName(item)}><KitPicture item={item} footage={footage} /></div>)}
              {single && <div className="kit-look-name">
                <span title={kitItemName(single)}>{kitItemName(single)}</span>
                <span className="kit-about" title={lookNote}>{lookNote}</span>
              </div>}
              {!previews.length && <span className="text-muted">No looks selected</span>}
            </div>
            <button type="button" className="kit-toggle" aria-expanded={showLooks} onClick={() => setShowLooks(!showLooks)}>
              Choose looks <Icon name={showLooks ? "down" : "chevron"} size={12} />
            </button>
          </div>
          {showLooks && <ul className="kit-options">{looks.map(choice)}</ul>}
        </section>}
        {skills.length > 0 && <section aria-label="Skills">
          <div className="kit-line kit-skill-heading"><h3>Skills</h3><span className="kit-about">{skillCount} included</span></div>
          <ul>{picked.map(choice)}</ul>
          {automatic.length > 0 && <AutomaticSkills skills={automatic} usedBy={usedBy} />}
          {unselected.length > 0 && <>
            <button type="button" className="kit-toggle kit-unselected" aria-expanded={showUnselected} onClick={() => setShowUnselected(!showUnselected)}>
              <Icon name={showUnselected ? "down" : "chevron"} size={13} />{plural(unselected.length, "unselected skill")}
            </button>
            {showUnselected && <ul>{unselected.map(choice)}</ul>}
          </>}
        </section>}
        {mainPreference && <section aria-label="Preferences" className="kit-preferences">
          <div className="kit-line">
            {preference(mainPreference.key)}
            {library.preferences.length > 1 && <button type="button" className="kit-toggle" aria-expanded={showPreferences} onClick={() => setShowPreferences(!showPreferences)}>
              More preferences <Icon name={showPreferences ? "down" : "chevron"} size={12} />
            </button>}
          </div>
          {showPreferences && library.preferences.filter(p => p !== mainPreference).map(p => preference(p.key))}
        </section>}
        <InlineError>{error}</InlineError>
      </div>
    </Modal>
  );
}
