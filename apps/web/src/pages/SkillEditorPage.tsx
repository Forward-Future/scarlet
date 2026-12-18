import { skillNavigation } from "./settingsEditorNavigation";
import { trackSave } from "../lib/pendingSaves";
import { clearSentDraft, useMessageDraft } from "../lib/localChoice";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { PreferenceSelect } from "../components/ui/PreferenceSelect";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBlocker, useNavigate, useParams } from "react-router-dom";
import { conflictPlace, expectedQuestionOf, ScarletApiError, skillSummary, textChanges, withOtherWording, type Skill, type SkillVersion, type Task } from "@scarlet/shared";
import { AgentChip, useAgentAvailability } from "../components/agent/AgentChip";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { chatFailure } from "./skills/chatFailure";
import { clockTime, dayName, nameFieldWidth } from "../lib/format";
import { useDeviceList } from "../lib/linkedDevices";
import { isActiveTask } from "../lib/taskRun";
import { diffLines } from "../lib/textDiff";
import { useBeforeUnloadGuard, useEscapeToLeave } from "../lib/uiHooks";
import { useAuthStore } from "../stores/auth";
import { composeSkill, slugify, splitFrontmatter, type SplitSkill } from "../lib/frontmatter";
import { useSkillsStore } from "../stores/skills";
import { ConfirmDialog, ErrorState, Icon, InlineError, Loading, Modal, Spinner, Toggle } from "../components/ui/primitives";
import { SyncStatus } from "../components/ui/SyncStatus";
import { Said } from "../components/review/RunBundle";
import { SkillCommandInput } from "../components/agent/SkillCommandInput";
import { MarkedKeywords, SkillInstructions } from "../components/agent/SkillInstructions";
import { normalizeSkillLines, revealSkillMatch, useSkillFind } from "../components/agent/SkillFind";
import { draftSummary, pageOf, readDraft, readKept, writeDraft, type Draft, type SavedSkill } from "./skills/skillDrafts";
import { changedIn, ChangedText, LATEST_VERSIONS, savedBy } from "./skills/SkillVersionDiff";
// The conversation beside the skill is built from the pieces of a project's chat, and the page's plain text links are the chat's.
import "../simple.css";

/** A skill's header and instructions as the page edits them, with the name and summary it is listed under. */
const partsOf = (skill: Skill) => {
  const parsed = splitFrontmatter(skill.content);
  return { ...parsed, frontmatter: { ...parsed.frontmatter, name: skill.name, description: skillSummary(skill) || parsed.frontmatter.description || "" } };
};

export function SkillEditorPage({ onReturnToEdit }: { onReturnToEdit?: () => void } = {}) {
  const { skillId } = useParams();
  const isNew = !skillId;
  const readEditor = skillNavigation.useRead();
  const navigate = useNavigate();
  const create = useSkillsStore((s) => s.create);
  const update = useSkillsStore((s) => s.update);
  const remove = useSkillsStore((s) => s.remove);
  const { view: devices } = useDeviceList();

  const [loaded, setLoaded] = useState<{ skill: Skill; versions: SkillVersion[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [original, setOriginal] = useState<SplitSkill>();
  const [enabled, setEnabled] = useState(true);
  const [favorite, setFavorite] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const creating = isNew && busy;
  const [err, setErr] = useState<string | null>(null);
  // What is wrong with the name, said beside the name.
  const [nameErr, setNameErr] = useState<string | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The skill as it stands, to edit, or a version picked from the history, shown with what it changed.
  // "other" is the wording another of the editor's computers gave lines that were changed on this one too.
  const [viewVersion, setViewVersion] = useState<number | "current" | "other">("current");
  // The history lists the latest versions until the editor asks for the older ones.
  const [allVersions, setAllVersions] = useState(false);
  const me = useAuthStore(s => s.user?.id);
  // Something on the page was changed since it was loaded or saved. It is unsaved unless the change was put back.
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(() => pageOf(name, description, body, enabled));
  const unsaved = dirty && pageOf(name, description, body, enabled, original) !== saved;
  // The page as it is this moment, for a save to tell whether it was typed in while the save was on its way.
  const pageNow = useRef("");
  pageNow.current = JSON.stringify([name, description, body, enabled]);
  // The conversation beside the skill: each change the editor asked for in words, and what came of it, in the order
  // asked. Scarlet saves each revision as a new version.
  const [edits, setEdits] = useState<Task[]>([]);
  const edit = edits.at(-1);
  const setEdit = (task: Task) => setEdits(all => all.some(t => t.id === task.id) ? all.map(t => t.id === task.id ? task : t) : [...all, task]);
  const thread = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const askId = useId();
  const messageKey = `scarlet.skillMessage.v1/${skillId ?? "new"}`;
  const [ask, setAsk] = useMessageDraft(messageKey);
  const [sending, setSending] = useState(false);
  const [askErr, setAskErr] = useState<string | null>(null);
  const { effective, unavailableReason } = useAgentAvailability();
  const working = !!edit && isActiveTask(edit.state);
  const question = edit?.state === "waiting_for_user" ? edit.question : null;
  // The message box takes a new request only while the page shows the skill as saved, which is what Scarlet revises:
  // the skill to edit, or its newest version with what it changed marked. It takes none while Scarlet has one. An
  // answer goes to the request that asked, whichever version shows.
  const boxOff = !question && (working || (viewVersion !== "current" && viewVersion !== loaded?.skill.version));

  // Unsaved edits are kept on this computer until they are saved or discarded, so a quit doesn't lose them.
  const draftKey = `scarlet.skillDraft.v1/${skillId ?? "new"}`;
  // Edits made on an earlier version than the one saved now: the skill was saved again after they were made, as when
  // a rule is approved in Learnings. They aren't put back over what was saved. They wait under a key of their own, and
  // a line over the instructions offers them, until the editor brings them back or discards them. Nothing else lets
  // edits go: ones made meanwhile are kept beside them, and what is unsaved on the page when they are brought back, when
  // an earlier version is restored, or when a save finds the skill was saved again, waits the same way. So several sets
  // can wait, the latest first, and the line offers the first.
  const keptKey = `${draftKey}/kept`;
  const [kept, setKept] = useState<Draft[]>([]);
  const keep = (waiting: Draft[]) => {
    writeDraft(keptKey, waiting);
    setKept(waiting);
  };
  const settle = () => {
    writeDraft(draftKey, null);
    setDirty(false);
  };
  const savedVersion = loaded?.skill.version;
  // The version saved as the page last loaded it, for a request that ends to tell whether it saved a new one.
  const savedVersionNow = useRef(savedVersion);
  savedVersionNow.current = savedVersion;
  useEffect(() => {
    if (!dirty) return;
    // A change that was put back leaves nothing to keep.
    writeDraft(draftKey, unsaved ? { name, description, body, enabled, version: savedVersion, whole: true } : null);
  }, [dirty, unsaved, name, description, body, enabled, draftKey, savedVersion]);
  /** What is unsaved on the page waits with the others, for what is about to take its place there. */
  const setAside = (waiting = kept) => keep(unsaved ? [{ name, description, body, enabled, version: savedVersion, whole: true }, ...waiting] : waiting);
  // The same for a save that is refused, which finds the page with what was typed while it was on its way.
  const setAsideNow = useRef(setAside);
  setAsideNow.current = setAside;
  const applyDraft = (draft: Draft, saved?: SavedSkill) => {
    setNameErr(null);
    setName(draft.name ?? "");
    setDescription(draftSummary(draft, saved));
    setBody(draft.body);
    setEnabled(draft.enabled !== false);
    setDirty(true);
  };
  /** Puts unsaved edits back on the page, unless the skill as `saved` has moved past them. */
  const restoreDraft = (saved?: SavedSkill) => {
    let draft = readDraft(draftKey);
    let waiting = saved ? readKept(keptKey) : [];
    if (draft && saved && draft.version !== undefined && draft.version < saved.skill.version) {
      waiting = [draft, ...waiting];
      writeDraft(keptKey, waiting);
      writeDraft(draftKey, null);
      draft = null;
    }
    setKept(waiting);
    if (draft) applyDraft(draft, saved);
    return !!draft;
  };
  const bringBack = () => {
    const [back, ...rest] = kept;
    if (!back || !loaded) return;
    // They go on the page in place of what is there. Unsaved, that is set aside in their place, so the line still has a way back to it.
    setAside(rest);
    applyDraft(back, loaded);
    // They were typed in this skill, so they go with its header and not with the one of a version restored since.
    setOriginal(partsOf(loaded.skill));
    setViewVersion("current");
  };
  const discardKept = () => keep(kept.slice(1));

  // Esc goes back to the library like the back link, as it leaves Settings, unless a dialog, menu or text field is
  // using it. Leaving would ask about unsaved changes, so until they're saved Esc moves focus to Save instead. A
  // request typed in the message box stays a draft. Until it is sent Esc moves to Send.
  const saveButton = useRef<HTMLButtonElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const typed = !!ask.trim();
  // The outline is for a focus the key put there, and focus set by script isn't always :focus-visible: the button is
  // marked until focus leaves it. A click on it shows no outline.
  const land = (button: HTMLButtonElement | null) => {
    if (!button) return;
    button.dataset.escFocus = "";
    button.addEventListener("blur", () => { delete button.dataset.escFocus; }, { once: true });
    button.focus();
    if (document.activeElement !== button) delete button.dataset.escFocus;
  };
  useEscapeToLeave(() => {
    if (unsaved) land(saveButton.current);
    else if (typed) land(sendButton.current);
    else navigate("/settings/skills");
  }, 'dialog[open], [role="menu"], [data-shortcut-overlay]');

  const leavingAfterSave = useRef(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    unsaved && !leavingAfterSave.current && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search));
  useBeforeUnloadGuard(unsaved);

  const show = (res: { skill: Skill; versions: SkillVersion[]; edits?: Task[] }) => {
    setLoaded(res);
    setEdits(res.edits ?? []);
    const original = partsOf(res.skill);
    const { name, description } = original.frontmatter;
    setName(name);
    setDescription(description);
    setOriginal(original);
    setBody(original.body);
    setEnabled(res.skill.enabled);
    setFavorite(!!res.skill.favorite);
    setSaved(pageOf(name, description, original.body, res.skill.enabled, original));
    if (!restoreDraft(res)) setDirty(false);
  };
  useLayoutEffect(() => {
    leavingAfterSave.current = false;
    // A failure belongs to the skill and the try it came from: another skill, or Retry, starts clean.
    setLoadError(null);
    setFavorite(false);
    setFavBusy(false);
    if (isNew) return void restoreDraft();
    setLoaded(null);
    setEdits([]);
    setViewVersion("current");
    setAskErr(null);
    return readEditor(skillId, loadAttempt, show, e => setLoadError(errorMessage(e)));
  }, [skillId, isNew, loadAttempt]);

  const content = useMemo(() => composeSkill({ name: slugify(name) || name, description }, body, original), [original, name, description, body]);
  // The history, newest first, by day: what each version changed, who saved it and when. The newest is the skill as
  // it stands. Picking one shows what it changed from the one before; the page goes back to editing with Done.
  const versionChoices = useMemo(() => {
    if (!loaded) return [];
    const newest = loaded.skill.version;
    return [...loaded.versions].reverse().map(v => ({
      value: v.version,
      label: v.from === "request" ? `“${v.note}”` : v.note ?? `v${v.version}`,
      detail: [savedBy(v, me), v.createdAt && clockTime(v.createdAt), `v${v.version}`].filter(Boolean).join(" · "),
      tag: v.version === newest ? "Now" : undefined,
      group: v.createdAt ? dayName(v.createdAt) : undefined,
    }));
  }, [loaded, me]);
  const shownChoices = allVersions ? versionChoices : versionChoices.slice(0, LATEST_VERSIONS);
  const older = versionChoices.length - shownChoices.length;
  const conflict = loaded?.skill.conflicts?.[0];
  const picked = loaded?.versions.find(v => v.version === viewVersion);
  const pickedBefore = picked && loaded?.versions.filter(v => v.version < picked.version).at(-1);
  const comparing = viewVersion === "other" && conflict;
  // A version picked from the history, as it read and with what it changed from the one before marked in it.
  const shownVersion = useMemo(() => {
    if (comparing) {
      // The whole skill, so every change can be chosen, less the part of its header that is the same.
      const { content, description } = loaded!.skill, other = withOtherWording(loaded!.skill, loaded!.versions, comparing);
      const all = diffLines(content, other), end = all.findIndex((l, i) => i > 0 && l.pieces.map(p => p.text).join("") === "---");
      const body = all.filter((l, i) => l.changed || i > end);
      return { description: diffLines(description, description), body, changes: textChanges(content, other).length,
        searchableBody: body.filter(l => l.pieces.some(p => p.kind !== "del")).map(l => l.pieces.map(p => p.kind === "del" ? "" : p.text).join("")).join("\n") };
    }
    if (!picked) return null;
    const now = splitFrontmatter(picked.content), was = pickedBefore ? splitFrontmatter(pickedBefore.content) : now;
    const searchableBody = normalizeSkillLines(now.body);
    return {
      description: diffLines(was.frontmatter.description ?? "", now.frontmatter.description ?? ""),
      body: diffLines(normalizeSkillLines(was.body), searchableBody),
      searchableBody,
      changes: 0,
    };
  }, [picked, pickedBefore, comparing, loaded]);
  const changesPane = useRef<HTMLDivElement>(null);
  const instructionsPane = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const find = useSkillFind({
    text: shownVersion?.searchableBody ?? body,
    readOnly: !!shownVersion || working || creating,
    onChange(value) { setBody(value); setDirty(true); },
    scope: instructionsPane,
    editor,
  });
  // The picked version opens at its first change.
  useEffect(() => {
    const pane = changesPane.current, first = pane?.querySelector<HTMLElement>("[data-changed]");
    if (pane && first && find.activeIndex < 0) pane.scrollTop = Math.max(0, first.offsetTop - pane.offsetTop - 60);
  }, [shownVersion]);
  useLayoutEffect(() => {
    const pane = changesPane.current;
    if (pane && find.activeIndex >= 0) revealSkillMatch(pane);
  }, [shownVersion, find.matches, find.activeIndex]);

  // The page isn't on the project's live feed, so it asks how the request is going. When it ends, the skill it
  // changed and its outcome arrive together.
  const editId = edit?.id;
  const editOwner = useRef<{ skillId?: string; editId?: string }>({ skillId, editId });
  useEffect(() => {
    const owner = { skillId, editId };
    editOwner.current = owner;
    return () => { editOwner.current = {}; };
  }, [skillId, editId, working]);
  async function showFinished(task: Task) {
    const owner = editOwner.current;
    if (!skillId || owner.skillId !== skillId || owner.editId !== task.id) return;
    const res = await computerApi().skill(skillId);
    if (editOwner.current !== owner) return;
    const revised = res.skill.version !== savedVersionNow.current;
    show(res);
    useSkillsStore.getState().apply(res.skill);
    // A version Scarlet saved opens as the history shows it, with what it changed marked, until the editor leaves
    // the page or presses Done. Another request revises it from there.
    setViewVersion(revised ? res.skill.version : "current");
    setEdit(task);
  }
  useEffect(() => {
    if (!working || !editId || !skillId) return;
    let gone = false;
    const timer = window.setInterval(() => {
      void computerApi().task(editId, "conversation").then(async ({ task }) => {
        if (gone) return;
        if (isActiveTask(task.state)) return setEdit(task);
        await showFinished(task);
        window.clearInterval(timer);
      }).catch(() => { /* The next ask tries again. */ });
    }, 1000);
    return () => { gone = true; window.clearInterval(timer); };
  }, [working, editId, skillId]);

  // The conversation opens at the latest and follows it.
  const latest = `${edits.length}/${edit?.state}`;
  useLayoutEffect(() => {
    if (thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [latest, !!loaded]);

  /** The skill was saved again since the page read it, as by a request in a chat. The page shows it so, and what was typed waits. */
  const showNewer = async (skillId: string) => {
    try {
      const res = await computerApi().skill(skillId);
      settle();
      show(res);
      setAsideNow.current();
      useSkillsStore.getState().apply(res.skill);
      setViewVersion("current");
      blocker.reset?.();
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  const save = async (andLeave = false): Promise<boolean> => {
    const slug = slugify(name);
    if (!slug) {
      // Any name will do: it is saved as a slug. Only one with no letter or digit in it leaves nothing to save.
      // The name is what is wrong with this save, so why an earlier one failed leaves the page.
      setErr(null);
      setNameErr(name.trim() ? "Use letters a–z or digits in the name" : "Name the skill");
      nameField.current?.focus();
      return false;
    }
    setBusy(true);
    setErr(null);
    setNameErr(null);
    try {
      const payload = isNew
        ? { name: slug, description, content, enabled, ...(favorite ? { favorite: true } : {}) }
        : { name: slug, description, content, enabled };
      const sent = pageNow.current;
      if (isNew) {
        const s = await create(payload);
        leavingAfterSave.current = true;
        settle();
        if (!andLeave) {
          if (onReturnToEdit) onReturnToEdit();
          else navigate(`/settings/skills/${s.id}`, { replace: true });
        }
      } else {
        const s = await update(skillId, { ...payload, baseVersion: savedVersion });
        setLoaded((l) => (l ? { ...l, skill: s } : l));
        const res = await computerApi().skill(skillId);
        // The page holds what was just saved, whatever was saved after it.
        setLoaded({ ...res, skill: s });
        // The name is saved as a slug ("My Skill" as my-skill). The field shows what was saved, unless it was typed in since.
        setName(typed => (slugify(typed) === slug ? res.skill.name : typed));
        setSaved(pageOf(res.skill.name, description, body, enabled, original));
        // What was typed since Save was pressed wasn't sent: it stays unsaved, with its draft.
        if (pageNow.current === sent) settle();
        setViewVersion("current");
      }
      if (andLeave && blocker.state === "blocked") blocker.proceed();
      return true;
    } catch (e) {
      if (skillId && e instanceof ScarletApiError && e.code === "skill_changed") await showNewer(skillId);
      else setErr(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const text = ask.trim();
    if (!text || sending || !skillId || boxOff) return;
    setAskErr(null);
    if (!question && !effective) return setAskErr(unavailableReason);
    setSending(true);
    try {
      if (question && edit) setEdit((await trackSave(computerApi().answerTask(edit.id, text, undefined, undefined, { expectedQuestion: expectedQuestionOf(edit) }))).task);
      else {
        // Scarlet revises the saved skill, so what's on the page is saved first.
        if (unsaved && !(await save())) return;
        setEdit((await trackSave(computerApi().editSkill(skillId, { prompt: text, ...effective! }))).task);
      }
      clearSentDraft(messageKey, ask);
    } catch (e) {
      setAskErr(errorMessage(e));
    } finally {
      setSending(false);
    }
  };

  const toggleFavorite = async () => {
    const next = !favorite;
    setFavorite(next);
    if (isNew || !skillId) return;
    setFavBusy(true);
    setErr(null);
    try {
      // The answer can be a later version than the one the page shows, which stays the one its text is saved from.
      setFavorite(!!(await update(skillId, { favorite: next })).favorite);
    } catch (e) {
      setFavorite(!next);
      setErr(errorMessage(e));
    } finally {
      setFavBusy(false);
    }
  };

  const settleConflict = async (use: boolean, index?: number) => {
    if (!conflict || !skillId || !loaded || !shownVersion) return;
    setBusy(true);
    setErr(null);
    try {
      const { skill } = await computerApi().settleSkillConflict(skillId, { createdAt: conflict.createdAt, use,
        ...(index !== undefined && { change: { index, of: shownVersion.changes, version: loaded.skill.version } }) });
      useSkillsStore.getState().apply(skill);
      show(await computerApi().skill(skillId));
      if (!skill.conflicts?.length) setViewVersion("current");
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const restore = (v: SkillVersion) => {
    // Only what was typed is set aside: a version restored before this one and left as it read is in the history.
    const read = original && pageOf(name, original.frontmatter.description ?? "", original.body, enabled, original);
    if (read !== pageOf(name, description, body, enabled, original)) setAside();
    const parsed = splitFrontmatter(v.content);
    setOriginal(parsed);
    setBody(parsed.body);
    setDescription(parsed.frontmatter.description ?? "");
    setViewVersion("current");
    setDirty(true);
  };

  // The toolbar is the window's top row, which moves it, except in a project's dialog (Create a skill), where it isn't.
  const drag = onReturnToEdit ? undefined : "deep";
  const back = <button className="btn-quiet" data-close={onReturnToEdit ? "" : undefined} aria-keyshortcuts="Escape"
    title={onReturnToEdit ? "Back to edit (Esc)" : "Skills (Esc)"} onClick={onReturnToEdit ?? (() => navigate("/settings/skills"))}>
    {onReturnToEdit ? "← Back to edit" : "← Skills"}
  </button>;
  // A skill that can't be read, or is still being read, has the way back, and Retry reads it again without reloading the window.
  if (!isNew && loadError) return <div className="flex-1 min-h-0 flex flex-col">
    <div className="skill-editor-toolbar" data-tauri-drag-region={drag}>{back}</div>
    <ErrorState title="Couldn’t load skill" body={loadError} onRetry={() => setLoadAttempt(n => n + 1)} />
  </div>;
  if (!isNew && !loaded) return <div className="flex-1 min-h-0 flex flex-col">
    <div className="skill-editor-toolbar" data-tauri-drag-region={drag}>{back}</div>
    <Loading label="Loading skill…" />
  </div>;

  const mark = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setDirty(true);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Marked while something is unsaved, as the Settings form is: Save then shows when Esc has put the keyboard on it. */}
      <div className="skill-editor-toolbar" data-tauri-drag-region={drag} data-unsaved={unsaved || undefined}>
        {back}
        {/* The name is edited where it reads. It is saved as a slug ("My Skill" as my-skill). */}
        <input id="sk-name" ref={nameField} className="skill-name" aria-label="Name" aria-invalid={nameErr ? true : undefined} value={name} disabled={working || creating} placeholder="new-skill" spellCheck={false}
          style={{ width: `calc(${nameFieldWidth(name, 9)}ch + 18px)` }} onChange={(e) => { setNameErr(null); mark(setName)(e.target.value); }} />
        {nameErr && <span role="alert" className="text-bad text-[12px]">{nameErr}</span>}
        {unsaved && <span className="chip bg-warn/15 text-warn">Unsaved</span>}
        <div className="flex-1" />
        {!isNew && !unsaved && loaded && loaded.skill.source !== "bundled" && loaded.skill.source !== "seed" && (
          <SyncStatus query={{ devices, kinds: ["skill"], itemId: loaded.skill.id }} />
        )}
        <AgentChip direction="down" variant="icon" />
        {versionChoices.length > 1 && (
          <PreferenceSelect compact label="Version history" value={viewVersion === "other" ? "current" : viewVersion} onChange={setViewVersion} options={shownChoices} valueLabel="History"
            more={older > 0 ? { label: `Show ${older} older ${older === 1 ? "version" : "versions"}`, onPick: () => setAllVersions(true) } : undefined} />
        )}
        {/* Delete is plain beside Save, and red only under the pointer: the dialog it opens is where the red is. */}
        {!isNew && (
          <button className="btn-quiet hover:text-bad" onClick={() => setConfirmDelete(true)} disabled={working}
            title={working ? "Wait for Scarlet to finish revising this skill." : undefined}>
            Delete
          </button>
        )}
        <button ref={saveButton} className="btn-primary" onClick={() => void save()} disabled={busy || working || (!isNew && !unsaved)}>
          {busy && <Spinner className="size-3" />} {isNew ? "Create skill" : "Save"}
        </button>
        {/* The window's own status ends the row, as on the other pages. */}
        {!onReturnToEdit && <WindowActions inSettings />}
      </div>

      <div className="skill-editor-body">
        {!isNew && (
          <aside className="skill-chat" aria-label="Ask Scarlet to change this skill">
            {/* Each request reads as one does in a project's chat, from the same pieces: the editor's words in a band
                with where the request stands at its right, then Scarlet's lines under the band. */}
            <div className="simple-chat" ref={thread}>
              {edits.map(e => {
                const asking = e.state === "waiting_for_user", active = isActiveTask(e.state);
                // A dot while Scarlet asks, a word once it stopped early, nothing once it's done. Stop follows while Scarlet has the request.
                const standing = asking ? <span className="unit-dot" aria-hidden /> : e.state === "cancelled" ? <span className="unit-word">Stopped</span>
                  : e.state === "failed" ? <span className="unit-word">Couldn’t finish</span> : null;
                return <div key={e.id} className="unit">
                  <div className="unit-msg">
                    <span className="simple-who">You</span>
                    <Said text={e.instruction}><MarkedKeywords text={e.instruction} /></Said>
                    <span className="unit-state">{standing}</span>
                    {active && <button type="button" className="simple-link unit-stop"
                      onClick={() => void computerApi().cancelTask(e.id).then(({ task }) => showFinished(task)).catch(err => setAskErr(errorMessage(err)))}>Stop</button>}
                  </div>
                  {asking ? <div className="req" data-state="asking"><div className="req-said">
                      <p className="req-say">{e.question}<button type="button" className="simple-link is-warn" onClick={() => box.current?.focus()}>Answer</button></p>
                    </div></div>
                    : active ? <div className="req" data-state="working" aria-busy><div className="req-row req-status"><span role="status" className="working-text">Revising the skill…</span></div></div>
                    : e.state === "done" ? <div className="req" data-state="done"><div className="req-said"><Said className="req-say" text={e.summary?.trim() || "Done."}><MarkedKeywords text={e.summary?.trim() || "Done."} /></Said></div></div>
                    : e.state === "failed" && e.error ? <div className="req" data-state="failed"><div className="req-said"><p className="req-say is-note is-bad">{chatFailure(e.error)}</p></div></div>
                    : null}
                </div>;
              })}
            </div>
            <div className="composer-dock">
              <InlineError>{askErr}</InlineError>
              <div className="composer-input">
                <div className="composer-box">
                  <div className="composer-row">
                    <SkillCommandInput inputRef={box} value={ask} skills={[]} plain id={askId} disabled={boxOff}
                      ariaLabel={question ? "Answer Scarlet" : "Tell Scarlet what to change in this skill"}
                      placeholder={question ? "Answer Scarlet…" : "Tell Scarlet what to change…"}
                      onChange={text => { setAsk(text); setAskErr(null); }} onSubmit={() => void send()} />
                    {sending && <Spinner className="size-3.5 shrink-0" />}
                    {typed && <button ref={sendButton} type="button" className="btn-primary composer-send shrink-0" aria-label="Send" title="Send"
                      disabled={sending || (working && !question)} onClick={() => void send()}>
                      <Icon name="arrow" size={15} />
                    </button>}
                  </div>
                </div>
              </div>
            </div>
          </aside>
        )}
        <div ref={instructionsPane} className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div className="skill-details">
            {/* One line says what the field is and what it's for. It grows with what's written in it. */}
            <label className="eyebrow" htmlFor="sk-desc">When to use it</label>
            <div className="skill-enabled">
              <button
                type="button"
                className={`skill-star skill-editor-star${favorite ? " is-favorite" : ""}`}
                aria-label={favorite ? "Unfavorite skill" : "Favorite skill"}
                aria-pressed={favorite}
                title={favorite ? "Remove from favorites" : "Favorite skill"}
                disabled={favBusy || creating}
                onClick={() => void toggleFavorite()}
              >
                <Icon name={favorite ? "star-filled" : "star"} size={14} />
              </button>
              <span>Enabled</span>
              <Toggle checked={enabled} onChange={mark(setEnabled)} label="Enabled" disabled={working || creating} />
            </div>
            {shownVersion ? <div className="field skill-version-text" aria-label="When to use it, in this version"><ChangedText lines={shownVersion.description} /></div>
              : <div className="skill-when">
                <span className="field" aria-hidden="true">{description}{"\u200b"}</span>
                <textarea id="sk-desc" className="field" rows={1} value={description} disabled={working || creating} onChange={(e) => mark(setDescription)(e.target.value)} />
              </div>}
            <InlineError>{err}</InlineError>
          </div>
          <div className="skill-instructions-head">
            <span className="eyebrow">Instructions</span>
            {comparing ? <>
              <span className="skill-version-said">How {comparing.computer} has it</span>
              <span className="flex-1" />
              {shownVersion?.changes !== 1 && <>
                <button type="button" className="simple-link" disabled={busy || working} onClick={() => void settleConflict(true)}>Accept all</button>
                <button type="button" className="simple-link" disabled={busy || working} onClick={() => void settleConflict(false)}>Reject all</button>
              </>}
              <button type="button" className="simple-link" onClick={() => setViewVersion("current")}>Later</button>
            </> : picked ? <>
              <span className="skill-version-said">{changedIn(picked, me)}</span>
              <span className="flex-1" />
              {picked.version === loaded?.skill.version
                ? pickedBefore && <button type="button" className="simple-link" disabled={working} onClick={() => restore(pickedBefore)}>Undo this change</button>
                : <button type="button" className="simple-link" disabled={working} onClick={() => restore(picked)}>Restore v{picked.version}</button>}
              <button type="button" className="simple-link" onClick={() => setViewVersion("current")}>Done</button>
            </> : <>
              {conflict && <span className="skill-kept" role="status">
                <span className="skill-kept-text">Also changed {conflictPlace(conflict)}, in the same place.</span>
                <button type="button" className="simple-link is-warn" onClick={() => setViewVersion("other")}>Compare</button>
              </span>}
              {/* A save can find both: a version that came with a question takes what was typed off the page. */}
              {kept[0] && loaded && <span className="skill-kept" role="status">
                {/* Edits set aside when others were brought back were made on the version that is saved now. */}
                <span className="skill-kept-text">{kept[0].version === loaded.skill.version ? "You have unsaved changes set aside." : `You have unsaved changes from before v${loaded.skill.version}.`}</span>
                <button type="button" className="simple-link" disabled={working} onClick={bringBack}>Bring them back</button>
                <button type="button" className="simple-link" onClick={discardKept}>Discard</button>
              </span>}
            </>}
            {find.controls}
          </div>
          {isNew && <p id="skill-style-help" className="px-4 pt-3 text-[13px] leading-5 text-muted">
            A skill tells Scarlet how you like to edit your videos. Describe what to keep, cut, or change in your own words.
          </p>}
          {shownVersion ? <div ref={changesPane} className="flex-1 min-h-0 w-full overflow-y-auto bg-bg px-4 py-3 font-mono text-[12.5px] leading-5 skill-version-text max-md:min-h-[250px]"
            aria-label={comparing ? `Skill markdown, from ${comparing.computer}` : `Skill markdown, v${picked!.version}`}>
            <ChangedText lines={shownVersion.body} find={find} choose={comparing ? change => <div className="skill-choose">
              <button type="button" className="simple-link" disabled={busy || working} title={`Use ${comparing.computer}’s wording here`} onClick={() => void settleConflict(true, change)}>Accept</button>
              <button type="button" className="simple-link" disabled={busy || working} title="Keep the wording here as it is" onClick={() => void settleConflict(false, change)}>Reject</button>
            </div> : undefined} />
          </div> : <SkillInstructions
            className="flex-1 w-full bg-bg px-4 py-3 font-mono text-[12.5px] leading-5 resize-none max-md:min-h-[250px]"
            value={body}
            box={editor}
            find={find}
            describedBy={isNew ? "skill-style-help" : undefined}
            placeholder={isNew ? "For interviews, leave a beat after a difficult question." : undefined}
            readOnly={working || creating}
            onChange={mark(setBody)}
          />}
          {find.feedback}
        </div>
      </div>

      <Modal open={blocker.state === "blocked"} onClose={() => { if (!busy) blocker.reset?.(); }} title="Save your skill changes?" footer={<>
        <button className="btn-ghost" disabled={busy} onClick={() => blocker.reset?.()}>Stay</button>
        <button className="btn-ghost" disabled={busy} onClick={() => { settle(); blocker.proceed?.(); }}>Discard changes</button>
        <button className="btn-primary" disabled={busy} onClick={() => void save(true)}>Save and leave</button>
      </>}>
        <p>Your skill has unsaved changes.</p>
        <InlineError>{nameErr ?? err}</InlineError>
      </Modal>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete skill “${loaded?.skill.name}”?`}
        body="Scarlet stops using it immediately. Version history is removed."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          if (!skillId) return;
          await remove(skillId);
          leavingAfterSave.current = true;
          settle();
          writeDraft(keptKey, null);
          navigate("/settings/skills");
        }}
      />
    </div>
  );
}
