import { learnNavigation } from "./settingsEditorNavigation";
import { clearSentDraft, moveMessageDraft, useMessageDraft } from "../lib/localChoice";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { create } from "zustand";
import {
  extractUrlsFromMessage,
  hasLearnDraftContent,
  learnStudyName,
  type LearnSession,
  type LearnVideo,
  type LearnVideoKeyFrame,
  type StyleGuideGraphic,
  type Task,
  type TaskEvent,
  type UpdateLearnStyleDraftRequest,
} from "@scarlet/shared";
import { AgentChip, useAgentAvailability } from "../components/agent/AgentChip";
import { SkillCommandInput } from "../components/agent/SkillCommandInput";
import { Said } from "../components/review/RunBundle";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { ConfirmDialog, ErrorState, Icon, InlineError, Loading, Modal, Spinner } from "../components/ui/primitives";
import type { ScarletApi } from "../lib/api";
import { errorMessage } from "../lib/client";
import { readSettings } from "../lib/settingsSaves";
import { trackSave } from "../lib/pendingSaves";
import { computerApi } from "../lib/computerApi";
import { desktop } from "../lib/desktop";
import { clock, fileBaseName, nameFieldWidth } from "../lib/format";
import { isComposing } from "../lib/hotkeys";
import { taskActivityLabel } from "../lib/taskActivity";
import { isActiveTask } from "../lib/taskRun";
import { useEscapeToLeave, useFileDropTarget, useStillOpen } from "../lib/uiHooks";
import { useLearnStore } from "../stores/learn";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { chatFailure } from "./skills/chatFailure";
import "../simple.css";

interface LearnLocationState {
  initialFiles?: Array<{ path: string }>;
}

interface CompareFrame {
  videoId: string;
  videoName: string;
  frame: LearnVideoKeyFrame;
  url: string;
}

function captionSummary(captionStyle: NonNullable<LearnSession["styleDraft"]["captionStyle"]>): string {
  const parts: string[] = [];
  if (captionStyle.fontFamily) parts.push(captionStyle.fontFamily);
  if (captionStyle.fontSize) parts.push(`${captionStyle.fontSize}px`);
  if (captionStyle.uppercase) parts.push("Uppercase");
  if (captionStyle.color) parts.push(captionStyle.color);
  return parts.join(" · ") || "Custom captions";
}

function levelDb(db: number): string {
  return `${String(db).replace("-", "−")} dB`;
}

export function LearnEditorPage() {
  const learnEnabled = useUiStore(s => !!s.alphaFeatures.learnFromVideos);
  const alphaLoaded = useUiStore(s => s.alphaFeaturesLoaded);

  useEffect(() => {
    if (learnEnabled || alphaLoaded) return;
    let active = true;
    void readSettings()
      .then(({ settings }) => { if (active) useUiStore.getState().setAlphaFeatures(settings.alphaFeatures ?? {}); })
      .catch(() => { if (active) useUiStore.setState({ alphaFeaturesLoaded: true }); });
    return () => { active = false; };
  }, [learnEnabled, alphaLoaded]);

  if (!learnEnabled) {
    if (!alphaLoaded) return <Loading label="Loading…" />;
    return <Navigate to="/settings" replace />;
  }
  return <LearnEditorView />;
}

/** What is under way for a study: videos being copied in, and a message that waits for them or is on its way. */
interface Underway {
  /** Each ends with what went wrong with any video that couldn't be added. */
  copies?: Promise<string | undefined>[];
  sending?: boolean;
  /** What came of them, until the page shows it: the run the message started, and what went wrong. */
  started?: Task;
  error?: string;
}

// A copy from another drive can take minutes. The editor may leave the page and come back meanwhile, so every visit to the
// study waits for what is under way and shows what came of it.
const useUnderway = create<Record<string, Underway>>(() => ({}));
const report = (id: string, news: Underway) => useUnderway.setState(all => ({ [id]: { ...all[id], ...news } }));
const copiesOf = (id: string) => useUnderway.getState()[id]?.copies ?? [];

async function copyIn(client: ScarletApi, id: string, items: Array<{ path: string }>) {
  // One that can't be added holds none of the others back. Those that failed are named by what was wrong.
  const failed = new Map<string, string[]>();
  for (const item of items) {
    try {
      const { learnSession } = await trackSave(client.uploadLearnVideo(id, item));
      useLearnStore.getState().apply(learnSession);
    } catch (err) {
      const why = errorMessage(err);
      failed.set(why, [...failed.get(why) ?? [], fileBaseName(item.path)]);
    }
  }
  if (failed.size) return [...failed].map(([why, names]) => items.length > 1 ? `${names.join(", ")}: ${why}` : why).join(" · ");
}

function LearnEditorView() {
  const { learnId } = useParams();
  const isNew = !learnId;
  const readEditor = learnNavigation.useRead();
  const navigate = useNavigate();
  const location = useLocation();

  const storeSession = useLearnStore(s => (learnId ? s.sessions.find(item => item.id === learnId) : undefined));
  const loadLibrary = useLearnStore(s => s.load);
  const remove = useLearnStore(s => s.remove);

  const [loaded, setLoaded] = useState<LearnSession | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const createdHere = useRef<string | undefined>(undefined);
  const stillOpen = useStillOpen();
  const consumedInitialFiles = useRef(false);
  /** The new study on its way from the engine. */
  const [making, setMaking] = useState<Promise<LearnSession | null>>();

  const session = useMemo(() => {
    if (isNew) return loaded && loaded.id === createdHere.current ? loaded : null;
    if (storeSession && loaded) {
      return storeSession.updatedAt >= loaded.updatedAt ? storeSession : loaded;
    }
    return storeSession ?? loaded;
  }, [isNew, storeSession, loaded]);
  // The editor can rename what the study saved. Until the lists are read, the study's own name stands for both.
  const styleName = useStyleGuidesStore(s => s.styleGuides.find(style => style.id === session?.styleGuideId)?.name) ?? session?.name;
  const skillName = useSkillsStore(s => s.skills.find(skill => skill.id === session?.skillId)?.name) ?? session?.name;

  const initialParams = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const [name, setName] = useState(() => storeSession?.name ?? "");
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [tab, setTab] = useState<"style" | "skill">(() => (initialParams.get("tab") === "skill" ? "skill" : "style"));
  const [compareOpen, setCompareOpen] = useState(() => initialParams.get("compare") === "1");
  const [compareIdx, setCompareIdx] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [selectedGraphic, setSelectedGraphic] = useState<StyleGuideGraphic | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Skill editor fields
  const [skillDesc, setSkillDesc] = useState("");
  const [skillInstructions, setSkillInstructions] = useState("");
  const [skillDirty, setSkillDirty] = useState(false);
  const skillRevision = useRef(0);
  const pendingSkill = useRef<{ id: string; revision: number; saved: Promise<boolean> }>(undefined);
  const markSkillDirty = () => {
    skillRevision.current++;
    setSkillDirty(true);
    setSaveNotice(null);
  };

  // Chat state
  const [edits, setEdits] = useState<Task[]>([]);
  const [activeEvents, setActiveEvents] = useState<TaskEvent[]>([]);
  const messageKey = (id?: string) => `scarlet.learnMessage.v1/${id ?? "new"}`;
  const [ask, setAsk] = useMessageDraft(messageKey(learnId));
  const [sending, setSending] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [askErr, setAskErr] = useState<string | null>(null);

  const threadRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const askId = useId();
  const { effective, unavailableReason } = useAgentAvailability();

  const edit = edits.at(-1);
  const setEdit = (task: Task) =>
    setEdits(all => (all.some(t => t.id === task.id) ? all.map(t => (t.id === task.id ? task : t)) : [...all, task]));

  const working = Boolean(edit && isActiveTask(edit.state));
  const question = edit?.state === "waiting_for_user" ? edit.question : null;
  const boxOff = !question && working;

  useEffect(() => {
    if (useLearnStore.getState().status === "idle") void loadLibrary();
  }, [loadLibrary]);

  useLayoutEffect(() => {
    const revision = ++skillRevision.current;
    setLoadError(null);
    setSaveNotice(null);
    const params = new URLSearchParams(location.search);
    setTab(params.get("tab") === "skill" ? "skill" : "style");
    setCompareOpen(params.get("compare") === "1");
    setCompareIdx(0);
    setSelectedGraphic(null);
    if (isNew) {
      createdHere.current = undefined;
      setLoaded(null);
      setEdits([]);
      setActiveEvents([]);
      setName("");
      setSkillDesc("");
      setSkillInstructions("");
      setSkillDirty(false);
      setNameErr(null);
      setAskErr(null);
      return;
    }
    // The study made here is already on the page, with what was added or started since. The read that began with the
    // route change can be older than that.
    if (createdHere.current === learnId) return;
    createdHere.current = undefined;
    const cached = useLearnStore.getState().sessions.find(s => s.id === learnId);
    setLoaded(null);
    setEdits([]);
    setActiveEvents([]);
    setName(cached?.name ?? "");
    setSkillDesc(cached?.skillDraft.description ?? "");
    setSkillInstructions(cached?.skillDraft.instructions ?? "");
    setSkillDirty(false);
    setNameErr(null);
    setAskErr(null);
    return readEditor(learnId, loadAttempt, res => {
      setLoaded(res.learnSession);
      setName(res.learnSession.name);
      if (revision === skillRevision.current) {
        setSkillDesc(res.learnSession.skillDraft.description);
        setSkillInstructions(res.learnSession.skillDraft.instructions);
      }
      setEdits(res.edits ?? []);
      useLearnStore.getState().apply(res.learnSession);
    }, err => setLoadError(errorMessage(err)));
  }, [learnId, isNew, loadAttempt]);

  // Sync draft updates arriving from the agent via WS when the editor hasn't locally modified Skill text.
  useEffect(() => {
    if (!session) return;
    if (!skillDirty) {
      setSkillDesc(session.skillDraft.description);
      setSkillInstructions(session.skillDraft.instructions);
    }
    if (!name && session.name) setName(session.name);
  }, [session?.updatedAt]);

  // Poll active learn_from_video task until it finishes and refresh session state.
  const editId = edit?.id;
  const activeLearnId = learnId ?? createdHere.current;
  useEffect(() => {
    if (!working || !editId || !activeLearnId) return;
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
        const refreshed = await computerApi().learnSession(activeLearnId).catch(() => null);
        if (gone) return;
        if (refreshed) {
          setLoaded(refreshed.learnSession);
          useLearnStore.getState().apply(refreshed.learnSession);
          setEdits(refreshed.edits ?? []);
          if (!skillDirty) {
            setSkillDesc(refreshed.learnSession.skillDraft.description);
            setSkillInstructions(refreshed.learnSession.skillDraft.instructions);
          }
          if (refreshed.learnSession.name) setName(refreshed.learnSession.name);
        } else if (++refreshMisses < 15) {
          // Keep polling if the session refresh hit a brief engine restart right as the task finished.
          return;
        } else {
          setEdit(task);
        }
        setActiveEvents([]);
        window.clearInterval(timer);
      }).catch(() => { /* Retry on next tick. */ });
    }, 1000);
    return () => { gone = true; window.clearInterval(timer); };
  }, [working, editId, activeLearnId, skillDirty]);

  const underway = useUnderway(s => (activeLearnId ? s[activeLearnId] : undefined));
  const busy = sending || !!underway?.sending;
  // Any visit shows what came of a message or a copy, once it has read the study.
  useLayoutEffect(() => {
    if (!activeLearnId || loaded?.id !== activeLearnId || !(underway?.started || underway?.error)) return;
    const { started, error } = underway;
    if (started) setEdits(all => (all.some(t => t.id === started.id) ? all : [...all, started]));
    if (error) setAskErr(error);
    report(activeLearnId, { started: undefined, error: undefined });
  }, [underway, activeLearnId, loaded?.id]);

  useEffect(() => {
    if (!loadError || isNew) return;
    const onReconnected = () => setLoadAttempt(n => n + 1);
    window.addEventListener("scarlet:reconnected", onReconnected);
    return () => window.removeEventListener("scarlet:reconnected", onReconnected);
  }, [loadError, isNew]);

  // Poll while any reference video is still preparing (in case WS reconnects).
  const hasPreparingVideo = Boolean(session?.videos.some(v => v.status === "preparing"));
  useEffect(() => {
    if (!hasPreparingVideo || !activeLearnId) return;
    let gone = false;
    const timer = window.setInterval(() => {
      void computerApi().learnSession(activeLearnId).then(res => {
        if (gone) return;
        setLoaded(res.learnSession);
        useLearnStore.getState().apply(res.learnSession);
      }).catch(() => { /* Retry on next tick. */ });
    }, 1500);
    return () => { gone = true; window.clearInterval(timer); };
  }, [hasPreparingVideo, activeLearnId]);

  useLayoutEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [edits.length, edit?.state, activeEvents.length]);

  const makeSession = async (): Promise<LearnSession | null> => {
    try {
      const created = await useLearnStore.getState().create({ name: learnStudyName(name) });
      createdHere.current = created.id;
      moveMessageDraft(messageKey(learnId), messageKey(created.id));
      setLoaded(created);
      setName(created.name);
      if (stillOpen.current) navigate(`/settings/learn/${created.id}`, { replace: true });
      return created;
    } catch (err) {
      setAskErr(errorMessage(err));
      return null;
    } finally {
      setMaking(undefined);
    }
  };

  /** The study on the page. Videos and a message that come while a new one is being made all wait for that one. */
  const ensureSession = () => {
    if (session) return Promise.resolve(session);
    const made = making ?? makeSession();
    setMaking(made);
    return made;
  };

  const handleIncomingFiles = async (items: Array<{ path: string }>) => {
    if (!items.length || working) return;
    // Still this computer once the editor has left Settings for a project on another one.
    const client = computerApi();
    setAskErr(null);
    const target = await ensureSession();
    if (!target) return;
    const { id } = target;
    const copy: Promise<string | undefined> = copyIn(client, id, items).then(error => {
      report(id, { copies: copiesOf(id).filter(c => c !== copy), ...(error && { error }) });
      return error;
    });
    report(id, { copies: [...copiesOf(id), copy] });
  };

  // Pick up videos dropped onto Settings -> Learn page before opening /settings/learn/new.
  useEffect(() => {
    const initial = (location.state as LearnLocationState | null)?.initialFiles;
    if (isNew && initial?.length && !consumedInitialFiles.current) {
      consumedInitialFiles.current = true;
      void handleIncomingFiles(initial);
    }
  }, [isNew, location.state]);

  // A study takes no video while Scarlet works on it, so the page doesn't offer to.
  const { over: dropping, dropProps } = useFileDropTarget(
    paths => void handleIncomingFiles(paths.map(path => ({ path }))),
    !working,
  );

  const pickVideos = async () => {
    const picked = await desktop.pickFile("Choose a reference video").catch(() => null);
    if (picked) void handleIncomingFiles([{ path: picked }]);
  };

  const commitName = async () => {
    if (!session) return;
    const raw = name.trim();
    const clean = raw ? learnStudyName(raw) : "";
    if (raw && !clean) {
      setNameErr("Use letters, numbers, and hyphens.");
      return;
    }
    setName(clean);
    setNameErr(null);
    if (clean === session.name) return;
    try {
      const updated = await useLearnStore.getState().update(session.id, { name: clean });
      setLoaded(updated);
    } catch (err) {
      setNameErr(errorMessage(err));
    }
  };

  const commitSkillDraft = async () => {
    if (!session || !skillDirty) return true;
    const { id } = session;
    const revision = skillRevision.current;
    const prior = pendingSkill.current;
    // Blur and Save can submit the same text. Serialize newer drafts behind older writes.
    if (prior?.id === id && prior.revision === revision) return prior.saved;
    const saved = (async () => {
      if (prior?.id === id) await prior.saved;
      try {
        const updated = await useLearnStore.getState().update(id, {
          skillDraft: { description: skillDesc, instructions: skillInstructions },
        });
        if (revision !== skillRevision.current) return false;
        setLoaded(updated);
        setSkillDirty(false);
        return true;
      } catch (err) {
        if (revision === skillRevision.current) setAskErr(errorMessage(err));
        return false;
      }
    })();
    pendingSkill.current = { id, revision, saved };
    try {
      return await saved;
    } finally {
      if (pendingSkill.current?.saved === saved) pendingSkill.current = undefined;
    }
  };

  const removeVideo = async (video: LearnVideo) => {
    if (!session || working) return;
    setAskErr(null);
    try {
      const { learnSession } = await computerApi().deleteLearnVideo(session.id, video.id);
      setLoaded(learnSession);
      useLearnStore.getState().apply(learnSession);
    } catch (err) {
      setAskErr(errorMessage(err));
    }
  };

  const removeStylePart = async (patch: UpdateLearnStyleDraftRequest) => {
    // A removal saves the whole list it is in, so one made before the last is saved would bring that item back.
    if (!session || working || removing) return;
    setRemoving(true);
    setAskErr(null);
    try {
      const updated = await useLearnStore.getState().update(session.id, { styleDraft: patch });
      setLoaded(updated);
    } catch (err) {
      setAskErr(errorMessage(err));
    } finally {
      setRemoving(false);
    }
  };

  const send = async (override?: string) => {
    if (busy || boxOff) return;
    const raw = (override ?? ask).trim();
    if (question && edit) {
      if (!raw) return;
      setSending(true);
      setAskErr(null);
      try {
        const { task } = await trackSave(computerApi().answerTask(edit.id, raw));
        setEdit(task);
        if (!override) clearSentDraft(messageKey(learnId), ask);
      } catch (err) {
        setAskErr(errorMessage(err));
      } finally {
        setSending(false);
      }
      return;
    }

    const { urls, remainingText } = extractUrlsFromMessage(raw);
    const hasVideos = Boolean((session?.videos.length ?? 0) > 0 || urls.length > 0 || making || underway?.copies?.length);
    if (!remainingText && !hasVideos) return;
    if (!effective) {
      setAskErr(unavailableReason ?? "Connect a model in Settings → Providers to study videos.");
      return;
    }

    const client = computerApi();
    setSending(true);
    setAskErr(null);
    setSaveNotice(null);
    const target = await ensureSession();
    setSending(false);
    if (!target) return;
    // The editor may leave the page from here on, so what comes of the message is kept with the study.
    const { id } = target;
    report(id, { sending: true });
    try {
      let latest = target;
      // Videos still being copied in go with the message. One that can't be added stops it, and the words stay in the box.
      while (copiesOf(id).length) {
        const failed = (await Promise.all(copiesOf(id))).filter(Boolean);
        if (failed.length) throw new Error(failed.join(" · "));
        latest = (await client.learnSession(id)).learnSession;
      }
      for (const url of urls) {
        const res = await trackSave(client.addLearnVideoUrl(id, { url }));
        latest = res.learnSession;
        useLearnStore.getState().apply(latest);
      }
      const { task } = await trackSave(client.runLearn(id, {
        prompt: remainingText,
        videoIds: latest.videos.map(v => v.id),
        agent: effective.agent,
        model: effective.model,
        effort: effective.effort,
        serviceTier: effective.serviceTier,
      }));
      report(id, { started: task });
      if (!override) clearSentDraft(messageKey(id), ask);
    } catch (err) {
      report(id, { error: errorMessage(err) });
    } finally {
      report(id, { sending: false });
    }
  };

  const saveToLibrary = async () => {
    if (!session || savingToLibrary || working) return;
    setSavingToLibrary(true);
    setAskErr(null);
    setNameErr(null);
    setSaveNotice(null);
    try {
      if (skillDirty && !await commitSkillDraft()) return;
      const raw = name.trim();
      const slug = raw ? learnStudyName(raw) : "";
      if (raw && !slug) {
        setNameErr("Use lowercase letters, numbers, and hyphens.");
        return;
      }
      const res = await trackSave(computerApi().saveLearnToLibrary(session.id, slug ? { name: slug } : {}));
      setLoaded(res.learnSession);
      setName(res.learnSession.name);
      useLearnStore.getState().apply(res.learnSession);
      useStyleGuidesStore.getState().apply(res.styleGuide);
      useSkillsStore.getState().apply(res.skill);
      setSaveNotice(`Saved @${res.styleGuide.name} and /${res.skill.name}`);
    } catch (err) {
      setAskErr(errorMessage(err));
    } finally {
      setSavingToLibrary(false);
    }
  };

  const compareFrames = useMemo<CompareFrame[]>(() => {
    if (!session) return [];
    const list: CompareFrame[] = [];
    for (const v of session.videos) {
      for (const frame of v.keyFrames) {
        list.push({
          videoId: v.id,
          videoName: v.name,
          frame,
          url: computerApi().learnVideoKeyFrameUrl(session.id, v.id, frame.id, v.posterUpdatedAt),
        });
      }
    }
    return list;
  }, [session]);

  useEffect(() => {
    if (compareIdx >= compareFrames.length) setCompareIdx(0);
  }, [compareFrames.length, compareIdx]);

  useEscapeToLeave(() => {
    if (lightboxOpen) { setLightboxOpen(false); return; }
    if (selectedGraphic) { setSelectedGraphic(null); return; }
    if (compareOpen) { setCompareOpen(false); return; }
    if (ask.trim()) { (sendButton.current ?? boxRef.current)?.focus(); return; }
    navigate("/settings/learn");
  });

  const back = (
    <Link className="btn-quiet" to="/settings/learn" aria-label="Back to Learn" aria-keyshortcuts="Escape" title="Back to Learn (Esc)">
      ← Learn
    </Link>
  );

  if (loadError) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="skill-editor-toolbar" data-tauri-drag-region="deep">{back}</div>
        <ErrorState title="Couldn’t load study" body={loadError} onRetry={() => setLoadAttempt(n => n + 1)} />
      </div>
    );
  }
  if (!isNew && !session) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="skill-editor-toolbar" data-tauri-drag-region="deep">{back}</div>
        <Loading label="Loading study…" />
      </div>
    );
  }

  const hasDraft = Boolean(session && hasLearnDraftContent(session));
  const readyVideos = session?.videos.filter(v => v.status === "ready") ?? [];
  const preparingVideos = session?.videos.filter(v => v.status === "preparing") ?? [];
  const previewUrl = session?.styleDraft.preview
    ? computerApi().learnPreviewUrl(session.id, session.styleDraft.preview.updatedAt)
    : undefined;
  const canCompare = Boolean(compareFrames.length > 0 && hasDraft);
  const activeCompareFrame = compareFrames[compareIdx] ?? compareFrames[0];
  const canSend = Boolean(ask.trim() || (!question && (session?.videos.length ?? 0) > 0 && edits.length === 0));
  const styleDraft = session?.styleDraft;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="skill-editor-toolbar" data-tauri-drag-region="deep">
        {back}
        <input
          id="learn-name"
          className="skill-name"
          aria-label="Study name"
          aria-invalid={nameErr ? true : undefined}
          value={name}
          disabled={working || savingToLibrary}
          placeholder="Untitled"
          spellCheck={false}
          style={{ width: `calc(${nameFieldWidth(name, 8)}ch + 16px)` }}
          onChange={e => { setNameErr(null); setSaveNotice(null); setName(e.target.value); }}
          data-save-on-blur="" onBlur={() => void commitName()}
          onKeyDown={e => {
            if (isComposing(e)) return;
            if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
          }}
        />
        {nameErr && <span role="alert" className="text-bad text-[12px]">{nameErr}</span>}
        {session?.styleGuideId && session.skillId && session.name && !saveNotice && (
          <span className="learn-saved-links">
            <Link to={`/settings/styles/${session.styleGuideId}`} className="simple-link learn-saved-link" title={`@${styleName}`}>@{styleName}</Link>
            <span className="text-dim shrink-0">·</span>
            <Link to={`/settings/skills/${session.skillId}`} className="simple-link learn-saved-link" title={`/${skillName}`}>/{skillName}</Link>
          </span>
        )}
        {saveNotice && <span role="status" className="text-[12px] text-muted">{saveNotice}</span>}
        <div className="flex-1" />
        <AgentChip direction="down" variant="icon" />
        {session && (
          <button
            type="button"
            className="btn-quiet hover:text-bad"
            disabled={working || savingToLibrary}
            title={working ? "Wait for Scarlet to finish studying." : undefined}
            onClick={() => setConfirmDelete(true)}
          >
            Delete
          </button>
        )}
        <button
          type="button"
          className="btn-primary"
          disabled={!hasDraft || working || savingToLibrary}
          onClick={() => void saveToLibrary()}
        >
          {savingToLibrary && <Spinner className="size-3" />}
          {session?.savedAt ? "Update" : "Save"}
        </button>
        <WindowActions inSettings />
      </div>

      <div {...dropProps} className="skill-editor-body relative">
        {/* Left pane: calm chat */}
        <aside className="skill-chat learn-chat" aria-label="Learn chat">
          <div className="learn-chat-scroll" ref={threadRef}>
            {session && session.videos.length > 0 && (
              <div className="learn-video-strip" aria-label="Reference videos">
                {session.videos.map(v => {
                  const poster = v.posterUpdatedAt
                    ? computerApi().learnVideoPosterUrl(session.id, v.id, v.posterUpdatedAt)
                    : undefined;
                  return (
                    <div key={v.id} className={`learn-video-chip${v.status === "failed" ? " is-failed" : ""}`}>
                      <span className="learn-video-thumb">
                        {poster ? (
                          <img src={poster} alt="" />
                        ) : v.status === "preparing" ? (
                          <Spinner className="size-3" />
                        ) : (
                          <Icon name="film" size={12} />
                        )}
                      </span>
                      <span className="learn-video-meta">
                        <span className="learn-video-name" title={v.name}>{v.name}</span>
                        <span className="learn-video-sub">
                          {v.status === "preparing"
                            ? "Preparing…"
                            : v.status === "failed"
                              ? (v.error || "Couldn’t read video")
                              : v.duration !== undefined
                                ? clock(v.duration)
                                : "Ready"}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="learn-video-remove"
                        aria-label={`Remove ${v.name}`}
                        title="Remove video"
                        disabled={working}
                        onClick={() => void removeVideo(v)}
                      >
                        <Icon name="x" size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {!isNew && !loaded ? <Loading label="Loading conversation…" /> : edits.length === 0 && (
              <div className="learn-chat-empty">
                <p>
                  Drop reference videos or paste a link to get started. Tell Scarlet what to copy — or leave it blank to study the whole style.
                </p>
              </div>
            )}

            {edits.map(e => {
              const asking = e.state === "waiting_for_user";
              const active = isActiveTask(e.state);
              const standing = e.state === "cancelled"
                ? "Stopped"
                : e.state === "failed"
                  ? "Couldn’t finish"
                  : null;
              const lastEv = active ? activeEvents.at(-1) : undefined;
              const liveActivity = lastEv ? taskActivityLabel(lastEv) : "Studying videos…";
              return (
                <div key={e.id} className="learn-turn">
                  <div className="learn-user-row">
                    <div className="learn-user-bubble">{e.instruction}</div>
                    {standing && <span className="learn-turn-state">{standing}</span>}
                    {active && (
                      <button
                        type="button"
                        className="simple-link learn-turn-stop"
                        onClick={() => void computerApi().cancelTask(e.id).then(({ task }) => setEdit(task)).catch(err => setAskErr(errorMessage(err)))}
                      >
                        Stop
                      </button>
                    )}
                  </div>
                  {asking ? (
                    <div className="learn-reply" data-state="asking">
                      <p className="learn-reply-text">
                        {e.question}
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
                  ) : active ? (
                    <div className="learn-reply" data-state="working" aria-busy>
                      <span role="status" className="working-text">{liveActivity || "Studying videos…"}</span>
                    </div>
                  ) : e.state === "done" ? (
                    <div className="learn-reply" data-state="done">
                      <Said full className="learn-reply-text" text={e.summary?.trim() || "Updated your Style and Skill."} />
                    </div>
                  ) : e.state === "failed" && e.error ? (
                    <div className="learn-reply" data-state="failed">
                      <p className="learn-reply-text text-bad">{chatFailure(e.error)}</p>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <div className="composer-dock">
            <InlineError>{askErr}</InlineError>
            <div className="composer-input">
              <div className="composer-box">
                <div className="composer-row">
                  <button
                    type="button"
                    className="btn-icon shrink-0 text-muted hover:text-fg"
                    aria-label="Add reference video"
                    title="Add reference video"
                    disabled={working || busy}
                    onClick={() => void pickVideos()}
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
                    ariaLabel={question ? "Answer Scarlet" : "Paste a link or ask Scarlet to tweak anything"}
                    placeholder={question ? "Answer Scarlet…" : "Paste a link or ask Scarlet to tweak anything…"}
                    onChange={text => { setAsk(text); setAskErr(null); }}
                    onSubmit={() => void send()}
                  />
                  {(busy || making || !!underway?.copies?.length) && <Spinner className="size-3.5 shrink-0" />}
                  {canSend && (
                    <button
                      ref={sendButton}
                      type="button"
                      className="btn-primary composer-send shrink-0"
                      aria-label="Send"
                      title="Send"
                      disabled={busy || boxOff}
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

        {/* Right pane: empty drop canvas before studying -> 2 tabs (Style | Skill) + quiet Compare once ready */}
        <main className="style-guide-preview-pane learn-stage-pane" aria-label="Learned Style and Skill">
          {!hasDraft ? (
            <div className="learn-empty-canvas">
              <div className="learn-empty-inner">
                {!working && (
                  <>
                    <span className="learn-empty-icon"><Icon name="upload" size={20} /></span>
                    <h2>Drop videos anywhere</h2>
                    <p>
                      Or paste a YouTube link in chat. Adding 2–3 videos helps Scarlet spot the consistent style.
                    </p>
                  </>
                )}
                {preparingVideos.length > 0 && (
                  <p className="learn-empty-status" role="status">
                    <Spinner className="size-3" /> Preparing {preparingVideos.length} {preparingVideos.length === 1 ? "video" : "videos"}…
                  </p>
                )}
                {readyVideos.length > 0 && !working && (
                  <button
                    type="button"
                    className="btn-primary mt-2"
                    disabled={busy}
                    onClick={() => void send()}
                  >
                    Study {readyVideos.length === 1 ? "video" : `${readyVideos.length} videos`}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="learn-stage">
              <div className="learn-stage-bar">
                <div className="learn-tabs" role="tablist" aria-label="Learned output">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "style"}
                    className={`learn-tab${tab === "style" ? " is-active" : ""}`}
                    onClick={() => setTab("style")}
                  >
                    Style
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "skill"}
                    className={`learn-tab${tab === "skill" ? " is-active" : ""}`}
                    onClick={() => setTab("skill")}
                  >
                    Skill
                  </button>
                </div>
                {tab === "style" && canCompare && (
                  <button
                    type="button"
                    className={`btn-quiet learn-compare-btn${compareOpen ? " is-active" : ""}`}
                    aria-pressed={compareOpen}
                    onClick={() => setCompareOpen(v => !v)}
                  >
                    <Icon name="compare" size={13} /> Compare
                  </button>
                )}
              </div>

              {tab === "style" && styleDraft && (
                <div className="learn-style-body">
                  {compareOpen && activeCompareFrame ? (
                    <div className="learn-compare-grid" aria-label="Reference versus recreated Style">
                      <div className="learn-compare-col">
                        <div className="learn-compare-head">
                          <span className="min-w-0 truncate" title={`Reference · ${activeCompareFrame.frame.label || clock(activeCompareFrame.frame.time)}`}>Reference · {activeCompareFrame.frame.label || clock(activeCompareFrame.frame.time)}</span>
                          {compareFrames.length > 1 && (
                            <span className="learn-compare-nav">
                              <button
                                type="button"
                                className="btn-icon"
                                aria-label="Previous reference frame"
                                onClick={() => setCompareIdx(i => (i - 1 + compareFrames.length) % compareFrames.length)}
                              >
                                ‹
                              </button>
                              <span className="learn-compare-count">{compareIdx + 1} / {compareFrames.length}</span>
                              <button
                                type="button"
                                className="btn-icon"
                                aria-label="Next reference frame"
                                onClick={() => setCompareIdx(i => (i + 1) % compareFrames.length)}
                              >
                                ›
                              </button>
                            </span>
                          )}
                        </div>
                        <div className="learn-compare-frame">
                          <img src={activeCompareFrame.url} alt={`Reference frame from ${activeCompareFrame.videoName}`} />
                        </div>
                      </div>
                      <div className="learn-compare-col">
                        <div className="learn-compare-head">
                          <span className="shrink-0 whitespace-nowrap">Recreated Style</span>
                          <span className="text-dim min-w-0 truncate" title={name ? `@${name}` : "Draft"}>{name ? `@${name}` : "Draft"}</span>
                        </div>
                        <div className="learn-compare-frame">
                          {previewUrl ? (
                            <img src={previewUrl} alt={`Recreated style preview for ${name || "study"}`} />
                          ) : (
                            <span className="learn-compare-empty">No preview rendered yet</span>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : previewUrl ? (
                    <button
                      type="button"
                      className="learn-preview-frame"
                      onClick={() => setLightboxOpen(true)}
                      title="Click to inspect full size"
                    >
                      <img src={previewUrl} alt={`Style preview for ${name || "study"}`} />
                    </button>
                  ) : null}

                  <div className="learn-style-rows">
                    {styleDraft.graphics.length > 0 && (
                      <section className="learn-group" aria-label="Graphics">
                        <h3 className="learn-group-title">Graphics</h3>
                        <ul className="learn-list">
                          {styleDraft.graphics.map(g => (
                            <li key={g.id} className="learn-item-row">
                              <button
                                type="button"
                                className="learn-row-main"
                                onClick={() => setSelectedGraphic(g)}
                              >
                                <span className="learn-row-icon"><Icon name="image" size={13} /></span>
                                <span className="learn-row-text">
                                  <span className="learn-row-name">{g.name}</span>
                                  <span className="learn-row-sub">{g.placement || g.usageRule || g.kind}</span>
                                </span>
                              </button>
                              <button
                                type="button"
                                className="btn-icon learn-row-remove"
                                aria-label={`Remove ${g.name}`}
                                title="Remove"
                                disabled={working || removing}
                                onClick={() => void removeStylePart({ graphics: styleDraft.graphics.filter(item => item.id !== g.id) })}
                              >
                                <Icon name="x" size={12} />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    {styleDraft.captionStyle && Object.keys(styleDraft.captionStyle).length > 0 && (
                      <section className="learn-group" aria-label="Captions">
                        <h3 className="learn-group-title">Captions</h3>
                        <ul className="learn-list">
                          <li className="learn-item-row">
                            <div className="learn-row-main is-static">
                              <span className="learn-row-icon"><Icon name="captions" size={13} /></span>
                              <span className="learn-row-text">
                                <span className="learn-row-name">Caption style</span>
                                <span className="learn-row-sub">{captionSummary(styleDraft.captionStyle)}</span>
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn-icon learn-row-remove"
                              aria-label="Remove caption style"
                              title="Remove"
                              disabled={working || removing}
                              onClick={() => void removeStylePart({ captionStyle: null })}
                            >
                              <Icon name="x" size={12} />
                            </button>
                          </li>
                        </ul>
                      </section>
                    )}

                    {styleDraft.transitions.length > 0 && (
                      <section className="learn-group" aria-label="Transitions">
                        <h3 className="learn-group-title">Transitions</h3>
                        <ul className="learn-list">
                          {styleDraft.transitions.map(t => (
                            <li key={t.id} className="learn-item-row">
                              <div className="learn-row-main is-static">
                                <span className="learn-row-icon"><Icon name="transitions" size={13} /></span>
                                <span className="learn-row-text">
                                  <span className="learn-row-name">{t.name}</span>
                                  <span className="learn-row-sub">
                                    {t.type} · {t.duration}s{t.usageRule ? ` · ${t.usageRule}` : ""}
                                  </span>
                                </span>
                              </div>
                              <button
                                type="button"
                                className="btn-icon learn-row-remove"
                                aria-label={`Remove ${t.name}`}
                                title="Remove"
                                disabled={working || removing}
                                onClick={() => void removeStylePart({ transitions: styleDraft.transitions.filter(item => item.id !== t.id) })}
                              >
                                <Icon name="x" size={12} />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    {styleDraft.sounds.length > 0 && (
                      <section className="learn-group" aria-label="Sounds">
                        <h3 className="learn-group-title">Sounds</h3>
                        <ul className="learn-list">
                          {styleDraft.sounds.map(s => (
                            <li key={s.id} className="learn-item-row">
                              <div className="learn-row-main is-static">
                                <span className="learn-row-icon"><Icon name="audio" size={13} /></span>
                                <span className="learn-row-text">
                                  <span className="learn-row-name">{s.name}</span>
                                  <span className="learn-row-sub">
                                    {levelDb(s.volumeDb)}{s.usageRule ? ` · ${s.usageRule}` : ""}
                                  </span>
                                </span>
                              </div>
                              <button
                                type="button"
                                className="btn-icon learn-row-remove"
                                aria-label={`Remove ${s.name}`}
                                title="Remove"
                                disabled={working || removing}
                                onClick={() => void removeStylePart({ sounds: styleDraft.sounds.filter(item => item.id !== s.id) })}
                              >
                                <Icon name="x" size={12} />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    {styleDraft.colorLook && (
                      <section className="learn-group" aria-label="Color look">
                        <h3 className="learn-group-title">Color look</h3>
                        <ul className="learn-list">
                          <li className="learn-item-row">
                            <div className="learn-row-main is-static">
                              <span className="learn-row-icon"><Icon name="bulb" size={13} /></span>
                              <span className="learn-row-text">
                                <span className="learn-row-name">{styleDraft.colorLook.name}</span>
                                <span className="learn-row-sub">{styleDraft.colorLook.notes || "Camera color adjustments"}</span>
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn-icon learn-row-remove"
                              aria-label="Remove color look"
                              title="Remove"
                              disabled={working || removing}
                              onClick={() => void removeStylePart({ colorLook: null })}
                            >
                              <Icon name="x" size={12} />
                            </button>
                          </li>
                        </ul>
                      </section>
                    )}
                  </div>
                </div>
              )}

              {tab === "skill" && (
                <div className="learn-skill-body">
                  <div className="learn-skill-linked">
                    Uses linked style <span className="font-mono text-fg">@{name || "your-style"}</span>
                  </div>
                  <label className="learn-skill-label" htmlFor="learn-skill-desc">Summary</label>
                  <input
                    id="learn-skill-desc"
                    className="field learn-skill-desc"
                    value={skillDesc}
                    maxLength={500}
                    disabled={working || savingToLibrary}
                    placeholder="One line describing when to use this skill…"
                    onChange={e => { setSkillDesc(e.target.value); markSkillDirty(); }}
                    data-save-on-blur="" onBlur={() => void commitSkillDraft()}
                  />
                  <label className="learn-skill-label mt-4" htmlFor="learn-skill-body">Instructions</label>
                  <textarea
                    id="learn-skill-body"
                    className="field learn-skill-textarea"
                    value={skillInstructions}
                    maxLength={50_000}
                    disabled={working || savingToLibrary}
                    placeholder="Pacing, structure, framing, and audio instructions…"
                    onChange={e => { setSkillInstructions(e.target.value); markSkillDirty(); }}
                    data-save-on-blur="" onBlur={() => void commitSkillDraft()}
                  />
                </div>
              )}
            </div>
          )}
        </main>

        {dropping && (
          <div className="sg-drop-overlay" aria-hidden="true">
            Drop videos to add to this study
          </div>
        )}
      </div>

      <Modal open={lightboxOpen && Boolean(previewUrl)} onClose={() => setLightboxOpen(false)} title={name ? `@${name}` : "Style preview"} width={1080}>
        {previewUrl && (
          <div className="style-guide-lightbox">
            <img src={previewUrl} alt={`Full size preview for ${name || "study"}`} />
          </div>
        )}
      </Modal>

      <Modal open={Boolean(selectedGraphic)} onClose={() => setSelectedGraphic(null)} title={selectedGraphic?.name ?? "Graphic"} width={720}>
        {selectedGraphic && (
          <div className="space-y-3">
            {selectedGraphic.placement && <p className="text-[12.5px] text-muted">{selectedGraphic.placement}</p>}
            {selectedGraphic.usageRule && <p className="text-[13px] text-fg">{selectedGraphic.usageRule}</p>}
            {session && selectedGraphic.html && (
              <div className="learn-graphic-modal-preview">
                <img
                  src={computerApi().learnGraphicThumbnailUrl(session.id, selectedGraphic.id, session.updatedAt)}
                  alt={selectedGraphic.name}
                />
              </div>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete study “${session?.name || "Untitled"}”?`}
        body="Removes the reference videos and draft from Learn. Any Style or Skill you already saved stays in your library."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          if (!session) return;
          await remove(session.id);
          navigate("/settings/learn");
        }}
      />
    </div>
  );
}
