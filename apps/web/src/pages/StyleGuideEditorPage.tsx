import { styleNavigation } from "./settingsEditorNavigation";
import { trackSave } from "../lib/pendingSaves";
import { clearSentDraft, draftText, moveMessageDraft, useMessageDraft } from "../lib/localChoice";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  expectedQuestionOf,
  slugifyStyleGuideName,
  type StyleGuideAsset,
  type StyleGuideRecord,
  type Task,
  type TaskEvent,
  type UpdateStyleGuideRequest,
} from "@scarlet/shared";
import { AgentChip, useAgentAvailability } from "../components/agent/AgentChip";
import { SkillCommandInput } from "../components/agent/SkillCommandInput";
import { Said } from "../components/review/RunBundle";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { ConfirmDialog, ErrorState, Icon, InlineError, Loading, Modal, Spinner, Toggle } from "../components/ui/primitives";
import { SyncStatus } from "../components/ui/SyncStatus";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { nameFieldWidth } from "../lib/format";
import { chatFailure } from "./skills/chatFailure";
import { pastedWordsWithPicture } from "../lib/dropTargets";
import { builtinStyleGuideByName } from "../lib/builtinStyleGuides";
import { desktop } from "../lib/desktop";
import { isComposing } from "../lib/hotkeys";
import { useDeviceList } from "../lib/linkedDevices";
import { taskActivityLabel } from "../lib/taskActivity";
import { isActiveTask } from "../lib/taskRun";
import { useBeforeUnloadGuard, useEscapeToLeave, useFileDropTarget, useStillOpen } from "../lib/uiHooks";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { PreviewBackdropMedia } from "./style-guide/PreviewBackdropMedia";
import { StyleRulesPreview } from "./style-guide/StyleRulesPreview";
import { StyleSpecimen } from "./style-guide/StyleSpecimen";
import { StyleStage } from "./style-guide/StyleStage";
import { useStyleSoundPlayer } from "./style-guide/stageAudio";
import "../simple.css";

interface EditorLocationState {
  initialFiles?: Array<File | { path: string }>;
  importedFrom?: string;
}

interface StagedFile {
  key: string;
  name: string;
  source: File | { path: string };
  uploaded?: StyleGuideAsset;
}

function uniqueSlug(base: string, existing: readonly StyleGuideRecord[]): string {
  const taken = new Set(existing.map(g => g.name.toLowerCase()));
  const root = slugifyStyleGuideName(base) || "style";
  if (!taken.has(root)) return root;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${root}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${root}-${Date.now()}`;
}

export function StyleGuideEditorPage() {
  const { styleGuideId } = useParams();
  const isNew = !styleGuideId;
  const readEditor = styleNavigation.useRead();
  const navigate = useNavigate();
  const location = useLocation();

  const library = useStyleGuidesStore(s => s.styleGuides);
  const storeGuide = useStyleGuidesStore(s => (styleGuideId ? s.styleGuides.find(g => g.id === styleGuideId) : undefined));
  const loadLibrary = useStyleGuidesStore(s => s.load);
  const create = useStyleGuidesStore(s => s.create);
  const update = useStyleGuidesStore(s => s.update);
  const remove = useStyleGuidesStore(s => s.remove);

  const [loaded, setLoaded] = useState<StyleGuideRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // The guide a send on the new page already created: a retry after a later step failed goes on with it.
  const createdHere = useRef<string | undefined>(undefined);
  // The request that makes the new page's style. A style file dropped before it ends goes into that style.
  const beingMade = useRef<Promise<StyleGuideRecord | null> | null>(null);
  const stillOpen = useStillOpen();

  // Merge live store updates (e.g. preview updated via WebSocket) with loaded record.
  const guide = useMemo(() => {
    if (isNew) return loaded && loaded.id === createdHere.current ? loaded : null;
    if (storeGuide && loaded) {
      return (storeGuide.updatedAt ?? "") >= (loaded.updatedAt ?? "") ? storeGuide : loaded;
    }
    return storeGuide ?? loaded;
  }, [isNew, storeGuide, loaded]);

  const [name, setName] = useState(() => storeGuide?.name ?? "");
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [isDefault, setIsDefault] = useState(() => storeGuide?.isDefault ?? false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const player = useStyleSoundPlayer(guide);

  const [edits, setEdits] = useState<Task[]>([]);
  const [activeEvents, setActiveEvents] = useState<TaskEvent[]>([]);
  const edit = edits.at(-1);
  const setEdit = (task: Task) =>
    setEdits(all => (all.some(t => t.id === task.id) ? all.map(t => (t.id === task.id ? task : t)) : [...all, task]));

  const messageKey = (id?: string) => `scarlet.styleMessage.v1/${id ?? "new"}`;
  const [ask, setAsk] = useMessageDraft(messageKey(styleGuideId));
  // What this page's box last said, for once it has closed.
  const lastAsk = useRef(ask);
  lastAsk.current = ask;
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([]);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [imports, setImports] = useState(0);
  const importingFile = imports > 0;
  const consumedInitialFiles = useRef(false);
  const consumedImportKey = useRef<string | null>(null);
  const [sending, setSending] = useState(false);
  // A staged file may only have a temporary file grant until the editor sends it.
  useBeforeUnloadGuard(stagedFiles.length > 0 || importingFile);
  const [askErr, setAskErr] = useState<string | null>(null);

  const threadRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const askId = useId();
  const { effective, unavailableReason } = useAgentAvailability();
  const { view: devices } = useDeviceList();

  const working = !!edit && isActiveTask(edit.state);
  const question = edit?.state === "waiting_for_user" ? edit.question : null;
  const boxOff = !question && working;
  // Until the style is there, a name, Default or message given meanwhile would miss it.
  const making = !guide && (sending || importingFile);

  useEffect(() => {
    if (useStyleGuidesStore.getState().status === "idle") void loadLibrary();
  }, [loadLibrary]);

  useLayoutEffect(() => {
    setLoadError(null);
    setRulesOpen(false);
    const importedFrom = (location.state as EditorLocationState | null)?.importedFrom;
    if (isNew) {
      createdHere.current = undefined;
      beingMade.current = null;
      setLoaded(null);
      setEdits([]);
      setActiveEvents([]);
      setName("");
      setIsDefault(false);
      setNameErr(null);
      setAskErr(null);
      setImportNote(null);
      return;
    }
    // The style made here is already on the page, with a name that may still be being typed.
    if (createdHere.current === styleGuideId) return;
    const cached = useStyleGuidesStore.getState().styleGuides.find(g => g.id === styleGuideId);
    setLoaded(null);
    setEdits([]);
    setActiveEvents([]);
    setName(cached?.name ?? "");
    setIsDefault(cached?.isDefault ?? false);
    setNameErr(null);
    setAskErr(null);
    if (importedFrom && consumedImportKey.current !== location.key) {
      consumedImportKey.current = location.key;
      setImportNote(`Imported settings from ${importedFrom}.`);
    } else if (!importedFrom) {
      setImportNote(null);
    }
    return readEditor(styleGuideId, loadAttempt, res => {
      setLoaded(res.styleGuide);
      setName(res.styleGuide.name);
      setIsDefault(res.styleGuide.isDefault);
      setEdits(res.edits ?? []);
      useStyleGuidesStore.getState().apply(res.styleGuide);
    }, err => setLoadError(errorMessage(err)));
  }, [styleGuideId, isNew, loadAttempt]);

  // Keep toolbar default state synchronized if another style guide took default via WS.
  useEffect(() => {
    if (guide) setIsDefault(guide.isDefault);
  }, [guide?.isDefault]);

  // Poll active style_guide_edit task and refresh guide + preview live as soon as Scarlet finishes.
  const editId = edit?.id;
  useEffect(() => {
    if (!working || !editId || !styleGuideId) return;
    let gone = false;
    let refreshMisses = 0;
    const timer = window.setInterval(() => {
      void computerApi().task(editId, "all").then(async ({ task, events }) => {
        if (gone) return;
        setActiveEvents(events);
        if (isActiveTask(task.state)) {
          refreshMisses = 0;
          setEdit(task);
          return;
        }
        const refreshed = await computerApi().styleGuide(styleGuideId).catch(() => null);
        if (gone) return;
        if (refreshed) {
          setLoaded(refreshed.styleGuide);
          useStyleGuidesStore.getState().apply(refreshed.styleGuide);
          setEdits(refreshed.edits ?? []);
        } else if (++refreshMisses < 15) {
          // Keep polling if the guide refresh hit a brief engine restart right as the task finished.
          return;
        } else {
          setEdit(task);
        }
        setActiveEvents([]);
        window.clearInterval(timer);
      }).catch(() => { /* Retry on next tick. */ });
    }, 1000);
    return () => { gone = true; window.clearInterval(timer); };
  }, [working, editId, styleGuideId]);

  useEffect(() => {
    if (!loadError || isNew) return;
    const onReconnected = () => setLoadAttempt(n => n + 1);
    window.addEventListener("scarlet:reconnected", onReconnected);
    return () => window.removeEventListener("scarlet:reconnected", onReconnected);
  }, [loadError, isNew]);

  // Keep chat scrolled to the newest message.
  useLayoutEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [edits.length, edit?.state, activeEvents.length]);

  const land = (el: HTMLElement | null) => {
    if (!el) return;
    el.dataset.escFocus = "";
    el.addEventListener("blur", () => { delete el.dataset.escFocus; }, { once: true });
    el.focus();
    if (document.activeElement !== el) delete el.dataset.escFocus;
  };
  useEscapeToLeave(() => {
    if (lightboxOpen) { setLightboxOpen(false); return; }
    if (rulesOpen) { setRulesOpen(false); return; }
    if (ask.trim() || stagedFiles.length > 0) { land(sendButton.current ?? boxRef.current); return; }
    navigate("/settings/styles");
  }, 'dialog[open], [role="menu"], [data-shortcut-overlay]');

  const stageItems = (items: Array<File | { path: string }>, opts: { keepImportNote?: boolean } = {}) => {
    if (!opts.keepImportNote) setImportNote(null);
    setStagedFiles(prev => [
      ...prev,
      ...items.map(source => ({
        key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: source instanceof File ? source.name : source.path.split(/[\\/]/).pop() || "file",
        source,
      })),
    ]);
  };

  /** Opens the style this page made, with the words waiting in its box, unless the editor has gone somewhere else. */
  const openMade = (id: string) => {
    // Words that changed since this page closed are another new style's.
    if (draftText(messageKey()) === lastAsk.current) moveMessageDraft(messageKey(), messageKey(id));
    if (stillOpen.current) navigate(`/settings/styles/${id}`, { replace: true });
  };

  const handleIncomingFiles = async (items: Array<File | { path: string }>) => {
    if (!items.length) return;
    setAskErr(null);
    const toStage: Array<File | { path: string }> = [];
    let latestImported: StyleGuideRecord | null = null;
    let latestImportedName = "";

    for (const item of items) {
      const fileName = item instanceof File ? item.name : item.path.split(/[\\/]/).pop() || "file";
      if (/\.json$/i.test(fileName)) {
        setImports(n => n + 1);
        try {
          const targetId = latestImported?.id ?? guide?.id ?? (await beingMade.current)?.id;
          const request = computerApi().importStyleGuideFile(item, { ...(targetId && { styleGuideId: targetId }), name: fileName });
          if (!targetId) beingMade.current = request.then(made => (made.imported ? made.styleGuide : null), () => null);
          const res = await request;
          if (res.imported) {
            latestImported = res.styleGuide;
            latestImportedName = fileName;
            if (!targetId) createdHere.current = res.styleGuide.id;
            setLoaded(res.styleGuide);
            useStyleGuidesStore.getState().apply(res.styleGuide);
            if (targetId) {
              setIsDefault(res.styleGuide.isDefault);
              continue;
            }
            // The file made this style: a name and Default already chosen on the page come before its own.
            if (name.trim()) await commitName(res.styleGuide);
            else setName(res.styleGuide.name);
            if (isDefault) await toggleDefault(true, res.styleGuide);
            else setIsDefault(res.styleGuide.isDefault);
            continue;
          }
        } catch (e) {
          setAskErr(errorMessage(e));
          continue;
        } finally {
          setImports(n => n - 1);
        }
      }
      toStage.push(item);
    }

    if (latestImported) {
      setImportNote(`Imported settings from ${latestImportedName}.`);
      if (isNew) openMade(latestImported.id);
    }
    if (toStage.length) {
      stageItems(toStage, { keepImportNote: Boolean(latestImported) });
      boxRef.current?.focus();
    }
  };

  // Pick up any style file dropped on the Style Guides gallery page before navigating to /new.
  useEffect(() => {
    if (consumedInitialFiles.current) return;
    const incoming = (location.state as EditorLocationState | null)?.initialFiles;
    if (!incoming?.length) return;
    consumedInitialFiles.current = true;
    void handleIncomingFiles(incoming);
  }, [location.state]);

  const { over: dropping, dropProps } = useFileDropTarget(
    paths => void handleIncomingFiles(paths.map(path => ({ path }))),
    !boxOff,
  );

  const exportStyleGuide = async () => {
    if (!guide) return;
    setAskErr(null);
    let definition: Record<string, unknown>;
    // The engine writes it, with the style's files in it and none of this computer's folders.
    try {
      const res = await computerApi().exportStyleGuide(guide.id);
      definition = res.definition;
    } catch (e) {
      setAskErr(errorMessage(e));
      return;
    }
    const payload = JSON.stringify(definition, null, 2);
    const fileName = `${guide.name}.style.json`;
    // The desktop window keeps no downloads: the file goes where a native Save dialog says, as an exported video does.
    // A dialog that was cancelled says nothing, and a save that failed says why.
    try {
      const choice = await desktop.chooseVideoExport(fileName);
      if (choice) await desktop.finishTextExport(choice.ticket, payload);
    } catch (e) {
      setAskErr(errorMessage(e));
    }
  };

  const pickFiles = async () => {
    const picked = await desktop.pickFile("Attach a style file (.json, .md, .yaml, .pdf), logo, font, audio, or .cube look file").catch(() => null);
    if (picked) void handleIncomingFiles([{ path: picked }]);
  };

  /** Saves what a press in the style's list took out of it. */
  const saveStylePart = async (patch: Pick<UpdateStyleGuideRequest, "transitions" | "graphics" | "sounds" | "colorLook">) => {
    if (!guide) return;
    const saved = await update(guide.id, patch);
    setLoaded(saved);
  };

  const handleGuideUpdated = (updated: StyleGuideRecord) => {
    setLoaded(updated);
    useStyleGuidesStore.getState().apply(updated);
  };

  const commitName = async (target = guide) => {
    if (!target) return;
    const slug = slugifyStyleGuideName(name);
    if (!slug) {
      setNameErr("Use letters or numbers");
      return;
    }
    if (slug === target.name) {
      setName(slug);
      setNameErr(null);
      return;
    }
    setSavingMeta(true);
    setNameErr(null);
    try {
      const saved = await update(target.id, { name: slug });
      setLoaded(saved);
      setName(saved.name);
    } catch (e) {
      setNameErr(errorMessage(e));
    } finally {
      setSavingMeta(false);
    }
  };

  const toggleDefault = async (checked: boolean, target = guide) => {
    setIsDefault(checked);
    if (!target) return;
    setSavingMeta(true);
    try {
      const saved = await update(target.id, { isDefault: checked });
      setLoaded(saved);
    } catch (e) {
      setIsDefault(target.isDefault);
      setAskErr(errorMessage(e));
    } finally {
      setSavingMeta(false);
    }
  };

  const send = async (overrideText?: string) => {
    const text = (overrideText ?? ask).trim();
    if ((!text && stagedFiles.length === 0) || sending || making || boxOff) return;
    setAskErr(null);
    if (!question && !effective) {
      setAskErr(unavailableReason);
      return;
    }
    setSending(true);
    try {
      let targetGuide = guide;
      if (!targetGuide) {
        const requestedSlug = slugifyStyleGuideName(name);
        const fallbackSeed = text
          ? text.split(/\s+/).slice(0, 3).join("-")
          : (stagedFiles[0]?.name.replace(/\.[^.]+$/, "") ?? "").slice(0, 48);
        const derived = requestedSlug || uniqueSlug(fallbackSeed, library);
        const request = create({ name: derived, isDefault });
        beingMade.current = request.catch(() => null);
        targetGuide = await request;
        createdHere.current = targetGuide.id;
        setLoaded(targetGuide);
        setName(targetGuide.name);
      }

      const uploaded: StyleGuideAsset[] = [];
      for (const item of stagedFiles) {
        if (item.uploaded) {
          uploaded.push(item.uploaded);
          continue;
        }
        const res = await trackSave(computerApi().uploadStyleGuideAsset(targetGuide.id, item.source, item.name));
        item.uploaded = res.asset;
        setStagedFiles(prev => prev.map(f => (f.key === item.key ? { ...f, uploaded: res.asset } : f)));
        uploaded.push(res.asset);
        setLoaded(res.styleGuide);
        useStyleGuidesStore.getState().apply(res.styleGuide);
      }

      const attachments = uploaded.length
        ? uploaded.map(({ id, name: fileName, size, mime }) => ({ id, name: fileName, size, ...(mime && { mime }) }))
        : undefined;

      if (question && edit) {
        const answered = await trackSave(computerApi().answerTask(
          edit.id,
          text,
          undefined,
          undefined,
          { attachments, expectedQuestion: expectedQuestionOf(edit) },
        ));
        setEdit(answered.task);
      } else {
        const started = await trackSave(computerApi().editStyleGuide(targetGuide.id, {
          prompt: text,
          ...(attachments && { attachments }),
          ...effective!,
        }));
        setEdit(started.task);
      }

      // A style file dropped meanwhile may have opened this style already, and the words being sent went along.
      if (!overrideText) for (const id of [styleGuideId, targetGuide.id]) clearSentDraft(messageKey(id), ask);
      // A file added since waits for the next message, as words typed since do.
      setStagedFiles(prev => prev.filter(f => !stagedFiles.some(sent => sent.key === f.key)));
      if (isNew) openMade(targetGuide.id);
    } catch (e) {
      setAskErr(errorMessage(e));
    } finally {
      setSending(false);
    }
  };

  const liveActivity = useMemo(() => {
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      const label = taskActivityLabel(activeEvents[i]!);
      if (label) return `${label}…`;
    }
    return "Updating the style…";
  }, [activeEvents]);

  const back = (
    <button className="btn-quiet" aria-keyshortcuts="Escape" title="Styles (Esc)" onClick={() => navigate("/settings/styles")}>
      ← Styles
    </button>
  );
  // A style that can't be read, or is still being read, has the way back, and its top row still moves the window.
  if (!isNew && loadError) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="skill-editor-toolbar" data-tauri-drag-region="deep">{back}</div>
        <ErrorState title="Couldn’t load style" body={loadError} onRetry={() => setLoadAttempt(n => n + 1)} />
      </div>
    );
  }
  if (!isNew && !guide) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="skill-editor-toolbar" data-tauri-drag-region="deep">{back}</div>
        <Loading label="Loading style…" />
      </div>
    );
  }

  const previewUrl = guide?.preview ? computerApi().styleGuidePreviewUrl(guide.id, guide.preview.updatedAt) : undefined;
  const fallbackPreset = !previewUrl && guide ? builtinStyleGuideByName(guide.name) : undefined;
  const hasVisualRules = Boolean(
    guide && (guide.instructions.trim() || (guide.captionStyle && Object.keys(guide.captionStyle).length > 0)),
  );
  const hasGuideContent = Boolean(
    hasVisualRules ||
    guide?.preview ||
    guide?.shots?.length ||
    guide?.transitions.length ||
    guide?.graphics.length ||
    guide?.sounds.length ||
    guide?.colorLook,
  );
  const canSend = Boolean(ask.trim() || stagedFiles.length > 0);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="skill-editor-toolbar" data-tauri-drag-region="deep">
        {back}
        <span className="style-guide-name-wrap">
          <span className="text-dim font-medium text-[14px]" aria-hidden="true">@</span>
          <input
            id="sg-name" data-save-on-blur=""
            className="skill-name"
            aria-label="Style name"
            aria-invalid={nameErr ? true : undefined}
            value={name}
            disabled={working || savingMeta || making}
            placeholder="my-style"
            spellCheck={false}
            style={{ width: `calc(${nameFieldWidth(name, 9)}ch + 16px)` }}
            onChange={e => { setNameErr(null); setName(e.target.value); }}
            onBlur={() => void commitName()}
            onKeyDown={e => {
              if (isComposing(e)) return;
              if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
            }}
          />
        </span>
        {nameErr && <span role="alert" className="text-bad text-[12px]">{nameErr}</span>}
        <label className="skill-enabled ml-2 cursor-pointer">
          <span>Default</span>
          <Toggle checked={isDefault} onChange={checked => void toggleDefault(checked)} label="Use as default style" disabled={working || savingMeta || making} />
        </label>
        <div className="flex-1" />
        {!isNew && guide && <SyncStatus query={{ devices, kinds: ["style"], itemId: guide.id }} />}
        <AgentChip direction="down" variant="icon" />
        {!isNew && guide && (
          <button
            type="button"
            className="btn-quiet"
            disabled={working}
            title="Export all settings (graphics, transitions, sounds, color look) as a .style.json file"
            onClick={() => void exportStyleGuide()}
          >
            Export
          </button>
        )}
        {!isNew && (
          <button
            type="button"
            className="btn-quiet hover:text-bad"
            disabled={working}
            title={working ? "Wait for Scarlet to finish updating this style." : undefined}
            onClick={() => setConfirmDelete(true)}
          >
            Delete
          </button>
        )}
        <WindowActions inSettings />
      </div>

      <div {...dropProps} className="skill-editor-body relative">
        <aside className="skill-chat" aria-label="Style chat">
          <div className="simple-chat" ref={threadRef}>
            {!isNew && !loaded ? <Loading label="Loading conversation…" /> : edits.length === 0 && (
              <div className="style-guide-chat-empty">
                <p>
                  {hasGuideContent
                    ? "This style is ready to use across your projects. Ask Scarlet to adjust anything or render a visual preview, or drop a file anywhere."
                    : "Describe what you want for captions, graphics, transitions, sounds, or color, or drop a style file, logo, font, audio clip, or .cube file anywhere. Scarlet shows it in the preview beside you and uses this style across your projects."}
                </p>
              </div>
            )}
            {edits.map(e => {
              const asking = e.state === "waiting_for_user";
              const active = isActiveTask(e.state);
              const standing = asking
                ? <span className="unit-dot" aria-hidden />
                : e.state === "cancelled"
                  ? <span className="unit-word">Stopped</span>
                  : e.state === "failed"
                    ? <span className="unit-word">Couldn’t finish</span>
                    : null;
              const files = e.context.attachments ?? [];
              return (
                <div key={e.id} className="unit">
                  <div className="unit-msg">
                    <span className="simple-who">You</span>
                    <div className="min-w-0 flex-1">
                      {e.instruction.trim() && <Said text={e.instruction}>{e.instruction}</Said>}
                      {files.length > 0 && (
                        <div className={e.instruction.trim() ? "style-guide-msg-files" : "style-guide-msg-files is-only"}>
                          {files.map(f => (
                            <span key={f.id} className="style-guide-msg-file" title={f.name}>
                              <Icon name="file" size={11} /><span className="min-w-0 truncate">{f.name}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="unit-state">{standing}</span>
                    {active && (
                      <button
                        type="button"
                        className="simple-link unit-stop"
                        onClick={() => void computerApi().cancelTask(e.id).then(({ task }) => setEdit(task)).catch(err => setAskErr(errorMessage(err)))}
                      >
                        Stop
                      </button>
                    )}
                  </div>
                  {asking ? (
                    <div className="req" data-state="asking">
                      <div className="req-said">
                        <p className="req-say">
                          {e.question}
                          <button type="button" className="simple-link is-warn" onClick={() => boxRef.current?.focus()}>Answer</button>
                        </p>
                        {e.questionChoices && e.questionChoices.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 mt-2">
                            {e.questionChoices.map(choice => (
                              <button key={choice} type="button" className="btn-ghost max-w-full whitespace-normal text-left leading-snug text-[12px] py-1 px-2.5" onClick={() => void send(choice)}>
                                {choice}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : active ? (
                    <div className="req" data-state="working" aria-busy>
                      <div className="req-row req-status">
                        <span role="status" className="working-text">{liveActivity}</span>
                      </div>
                    </div>
                  ) : e.state === "done" ? (
                    <div className="req" data-state="done">
                      <div className="req-said">
                        <Said className="req-say" text={e.summary?.trim() || "Updated preview."}>{e.summary?.trim() || "Updated preview."}</Said>
                      </div>
                    </div>
                  ) : e.state === "failed" && e.error ? (
                    <div className="req" data-state="failed">
                      <div className="req-said">
                        <p className="req-say is-note is-bad">{chatFailure(e.error)}</p>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="composer-dock">
            <InlineError>{askErr}</InlineError>
            {importNote && (
              <div className="sg-import-note">
                <span className="min-w-0 [overflow-wrap:anywhere]">{importNote}</span>
                <button type="button" className="btn-icon shrink-0" aria-label="Dismiss import notice" title="Dismiss" onClick={() => setImportNote(null)}>
                  <Icon name="x" size={11} />
                </button>
              </div>
            )}
            <div className="composer-input">
              {stagedFiles.length > 0 && (
                <div className="composer-files" role="group" aria-label="Files attached to your message">
                  {stagedFiles.map(file => (
                    <div key={file.key} className="composer-file is-ready" title={file.name}>
                      <span className="composer-file-icon"><Icon name="file" size={12} /></span>
                      <span className="composer-file-name">{file.name}</span>
                      <button
                        type="button"
                        className="composer-file-remove"
                        aria-label={`Remove ${file.name}`}
                        title="Remove"
                        onClick={() => setStagedFiles(prev => prev.filter(f => f.key !== file.key))}
                      >
                        <Icon name="x" size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div
                className="composer-box"
                onPaste={e => {
                  const files = Array.from(e.clipboardData?.files ?? []);
                  if (!files.length || pastedWordsWithPicture(e.clipboardData)) return;
                  e.preventDefault();
                  void handleIncomingFiles(files);
                }}
              >
                <div className="composer-row">
                  <button
                    type="button"
                    className="btn-icon shrink-0 text-muted hover:text-fg"
                    aria-label="Attach style file, logo, font, audio, or look file"
                    title="Attach style file (.json, .md, .yaml, .pdf), logo, font, audio, or .cube look file"
                    disabled={boxOff || sending || importingFile}
                    onClick={() => void pickFiles()}
                  >
                    <Icon name="paperclip" size={14} />
                  </button>
                  <SkillCommandInput
                    inputRef={boxRef}
                    value={ask}
                    skills={[]}
                    plain
                    id={askId}
                    disabled={boxOff}
                    ariaLabel={question ? "Answer Scarlet" : "Describe captions, graphics, transitions, sounds, or color look, or drop files"}
                    placeholder={question ? "Answer Scarlet…" : "Describe this style, or drop a file…"}
                    onChange={text => { setAsk(text); setAskErr(null); }}
                    onSubmit={() => void send()}
                  />
                  {sending && <Spinner className="size-3.5 shrink-0" />}
                  {canSend && (
                    <button
                      ref={sendButton}
                      type="button"
                      className="btn-primary composer-send shrink-0"
                      aria-label="Send"
                      title="Send"
                      disabled={sending || making || boxOff}
                      onClick={() => void send()}
                    >
                      <Icon name="arrow" size={15} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </aside>

        <main className="style-guide-preview-pane" aria-label="Style preview">
          <StyleStage
            guide={guide}
            disabled={working || savingMeta}
            player={player}
            onSave={saveStylePart}
            onGuideUpdated={handleGuideUpdated}
            glowUrl={previewUrl}
            zoomable={Boolean(previewUrl)}
            graphics={previewUrl ? (
              <button
                type="button"
                className="style-guide-preview-frame is-clickable"
                onClick={() => setLightboxOpen(true)}
                title="Click to inspect full size"
              >
                <img src={previewUrl} alt={`Live preview of @${guide!.name}`} />
              </button>
            ) : fallbackPreset ? (
              <div className="style-guide-preview-frame">
                <StyleSpecimen preset={fallbackPreset} />
              </div>
            ) : hasVisualRules && guide ? (
              <StyleRulesPreview
                guide={guide}
                working={working || sending}
                canRender={Boolean(effective) && !boxOff}
                renderDisabledReason={unavailableReason}
                onRenderPreview={() => void send("Render a 16:9 visual preview sheet from this style's rules.")}
                onViewRules={() => setRulesOpen(true)}
              />
            ) : guide?.previewBackdrop ? (
              <div className="style-guide-preview-frame is-backdrop">
                <PreviewBackdropMedia guide={guide} interactive />
              </div>
            ) : (
              <div className="style-guide-preview-frame is-empty">
                <span className="style-guide-preview-placeholder-title">Live preview</span>
                <span className="style-guide-preview-placeholder-body">
                  Describe what you want or drop a logo, font, audio clip, or screenshot in chat.
                </span>
              </div>
            )}
          />
        </main>
        {dropping && (
          <div className="sg-drop-overlay" aria-hidden="true">
            Drop a style file (.json, .md, .yaml, .pdf) or asset to import or attach to chat
          </div>
        )}
      </div>

      <Modal open={lightboxOpen && !!previewUrl} onClose={() => setLightboxOpen(false)} title={`@${guide?.name ?? ""}`} width={1080}>
        {previewUrl && (
          <div className="style-guide-lightbox">
            <img src={previewUrl} alt={`Full size preview of @${guide?.name}`} />
          </div>
        )}
      </Modal>

      <Modal open={rulesOpen && Boolean(guide?.instructions.trim())} onClose={() => setRulesOpen(false)} title={`@${guide?.name ?? ""} rules`} width={760}>
        {guide?.instructions.trim() && (
          <div className="style-guide-rules-modal">
            <pre>{guide.instructions.trim()}</pre>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete style “@${guide?.name}”?`}
        body="Scarlet will stop using this style and remove its attached files and preview."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          if (!guide) return;
          await remove(guide.id);
          navigate("/settings/styles");
        }}
      />
    </div>
  );
}
