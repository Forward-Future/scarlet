import type { EditorMarkedFrame, MarkedRange as SharedMarkedRange, MessageTime, UpdateEditorMarksRequest } from "@scarlet/shared";
import { api } from "./client";
import { ownerFields } from "./requestLog";
import { usePictureMarksStore, type MarkedFrame } from "../stores/pictureMarks";
import { usePlayerStore } from "../stores/player";
import { useShownCutStore } from "../stores/shownCut";
import { markedRangeOf, useUiStore } from "../stores/ui";

export const MARKED_FRAME_DEBOUNCE_MS = 250;
export const SELECTED_RANGE_DEBOUNCE_MS = 250;
export const POSITION_DEBOUNCE_MS = 400;

export interface EditorMarksTarget {
  version?: string;
  mediaId?: string;
}

interface SyncHandle {
  stop(): void;
  onTargetChanged(): void;
}

const activeSyncs = new Map<string, SyncHandle>();
const projectTargets = new Map<string, EditorMarksTarget>();

function buildMarkedFrame(frame: MarkedFrame | undefined): EditorMarkedFrame | null {
  if (!frame || !frame.marks.length || !Number.isFinite(frame.time) || frame.time < 0) return null;
  return {
    time: frame.time,
    ...(frame.version ? { version: frame.version } : {}),
    ...(frame.mediaId ? { mediaId: frame.mediaId } : {}),
    marks: frame.marks.slice(0, 20),
  };
}

function uiBelongsToProject(draftOwner: string | null, projectId: string): boolean {
  if (draftOwner === null) return true;
  return ownerFields(draftOwner).project === projectId;
}

function buildSelectedRange(
  state: Pick<ReturnType<typeof useUiStore.getState>, "draftOwner" | "agentContext">,
  projectId: string,
): SharedMarkedRange | null {
  if (!uiBelongsToProject(state.draftOwner, projectId)) return null;
  const range = markedRangeOf(state.agentContext);
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end < 0) return null;
  return {
    start: range.start,
    end: range.end,
    ...(range.version ? { version: range.version } : {}),
    ...(range.mediaId ? { mediaId: range.mediaId } : {}),
  };
}

function currentTarget(projectId: string): EditorMarksTarget {
  const override = projectTargets.get(projectId);
  if (override) return override;
  const shown = useShownCutStore.getState();
  if (shown.projectId && shown.projectId !== projectId) return {};
  const version = shown.timeline?.version ?? shown.head ?? undefined;
  return version ? { version } : {};
}

function buildPosition(projectId: string): MessageTime | null {
  const { time } = usePlayerStore.getState();
  if (!Number.isFinite(time) || time < 0) return null;
  const target = currentTarget(projectId);
  return {
    time,
    ...(target.version ? { version: target.version } : {}),
    ...(target.mediaId ? { mediaId: target.mediaId } : {}),
  };
}

function sendUpdate(projectId: string, body: UpdateEditorMarksRequest) {
  const setEditorMarks = (api as Partial<Pick<typeof api, "setEditorMarks">> | undefined)?.setEditorMarks;
  if (typeof setEditorMarks !== "function") return;
  try {
    Promise.resolve(setEditorMarks.call(api, projectId, body)).catch(() => undefined);
  } catch {
    // Ignore synchronous validation/transport errors from partial mocks or teardown.
  }
}

/**
 * Tell the marks sync which timeline version or source media the active workspace player is showing.
 * Passing `undefined` clears the override on unmount without triggering a sync.
 */
export function setEditorMarksTarget(projectId: string, target: EditorMarksTarget | undefined) {
  if (!target) {
    projectTargets.delete(projectId);
    return;
  }
  const normalized: EditorMarksTarget = {
    ...(target.version ? { version: target.version } : {}),
    ...(target.mediaId ? { mediaId: target.mediaId } : {}),
  };
  projectTargets.set(projectId, normalized);
  activeSyncs.get(projectId)?.onTargetChanged();
}

/**
 * Sync live picture marks, selected timeline range, and paused/scrubbed playhead position for `projectId`
 * to the Scarlet engine via `api.setEditorMarks`. Returns a cleanup function that stops syncing.
 */
export function startEditorMarksSync(projectId: string): () => void {
  activeSyncs.get(projectId)?.stop();

  let stopped = false;

  let lastMarkedFrameJson = JSON.stringify(null);
  let scheduledMarkedFrameJson: string | undefined;
  let markedFrameTimer: ReturnType<typeof setTimeout> | undefined;

  let lastSelectedRangeJson = JSON.stringify(null);
  let scheduledSelectedRangeJson: string | undefined;
  let selectedRangeTimer: ReturnType<typeof setTimeout> | undefined;

  let lastPositionJson: string | undefined;
  let scheduledPositionJson: string | undefined;
  let positionTimer: ReturnType<typeof setTimeout> | undefined;
  let positionMicrotaskQueued = false;
  let lastTargetJson = JSON.stringify(currentTarget(projectId));

  const cancelMarkedFrame = () => {
    clearTimeout(markedFrameTimer);
    markedFrameTimer = undefined;
    scheduledMarkedFrameJson = undefined;
  };

  const flushMarkedFrame = () => {
    cancelMarkedFrame();
    if (stopped) return;
    const next = buildMarkedFrame(usePictureMarksStore.getState().byProject[projectId]);
    const json = JSON.stringify(next);
    if (json === lastMarkedFrameJson) return;
    lastMarkedFrameJson = json;
    sendUpdate(projectId, { markedFrame: next });
  };

  const syncMarkedFrame = () => {
    if (stopped) return;
    const next = buildMarkedFrame(usePictureMarksStore.getState().byProject[projectId]);
    const json = JSON.stringify(next);
    if (next === null) {
      flushMarkedFrame();
      return;
    }
    if (json === lastMarkedFrameJson) {
      cancelMarkedFrame();
      return;
    }
    if (markedFrameTimer !== undefined && json === scheduledMarkedFrameJson) return;
    clearTimeout(markedFrameTimer);
    scheduledMarkedFrameJson = json;
    markedFrameTimer = setTimeout(flushMarkedFrame, MARKED_FRAME_DEBOUNCE_MS);
  };

  const cancelSelectedRange = () => {
    clearTimeout(selectedRangeTimer);
    selectedRangeTimer = undefined;
    scheduledSelectedRangeJson = undefined;
  };

  const flushSelectedRange = () => {
    cancelSelectedRange();
    if (stopped) return;
    const next = buildSelectedRange(useUiStore.getState(), projectId);
    const json = JSON.stringify(next);
    if (json === lastSelectedRangeJson) return;
    lastSelectedRangeJson = json;
    sendUpdate(projectId, { selectedRange: next });
  };

  const syncSelectedRange = () => {
    if (stopped) return;
    const next = buildSelectedRange(useUiStore.getState(), projectId);
    const json = JSON.stringify(next);
    if (json === lastSelectedRangeJson) {
      cancelSelectedRange();
      return;
    }
    if (selectedRangeTimer !== undefined && json === scheduledSelectedRangeJson) return;
    clearTimeout(selectedRangeTimer);
    scheduledSelectedRangeJson = json;
    selectedRangeTimer = setTimeout(flushSelectedRange, SELECTED_RANGE_DEBOUNCE_MS);
  };

  const cancelPosition = () => {
    clearTimeout(positionTimer);
    positionTimer = undefined;
    scheduledPositionJson = undefined;
    positionMicrotaskQueued = false;
  };

  const flushPosition = () => {
    cancelPosition();
    if (stopped) return;
    const next = buildPosition(projectId);
    if (!next) return;
    const json = JSON.stringify(next);
    if (json === lastPositionJson) return;
    lastPositionJson = json;
    sendUpdate(projectId, { position: next });
  };

  const schedulePosition = () => {
    if (stopped) return;
    const player = usePlayerStore.getState();
    if (player.playing) {
      cancelPosition();
      return;
    }
    if (positionMicrotaskQueued) return;
    const next = buildPosition(projectId);
    if (!next) return;
    const json = JSON.stringify(next);
    if (json === lastPositionJson) {
      clearTimeout(positionTimer);
      positionTimer = undefined;
      scheduledPositionJson = undefined;
      return;
    }
    if (positionTimer !== undefined && json === scheduledPositionJson) return;
    clearTimeout(positionTimer);
    scheduledPositionJson = json;
    positionTimer = setTimeout(flushPosition, POSITION_DEBOUNCE_MS);
  };

  const flushPositionSoon = () => {
    if (stopped || positionMicrotaskQueued) return;
    clearTimeout(positionTimer);
    positionTimer = undefined;
    scheduledPositionJson = undefined;
    positionMicrotaskQueued = true;
    queueMicrotask(() => {
      positionMicrotaskQueued = false;
      if (stopped) return;
      const player = usePlayerStore.getState();
      if (player.playing || player.scrubGesture) return;
      flushPosition();
    });
  };

  const handleTargetChange = () => {
    if (stopped) return;
    const target = currentTarget(projectId);
    const json = JSON.stringify(target);
    if (json === lastTargetJson) return;
    lastTargetJson = json;
    if (!usePlayerStore.getState().playing && (target.version || target.mediaId || lastPositionJson !== undefined)) {
      schedulePosition();
    }
  };

  const unsubMarks = usePictureMarksStore.subscribe((state, prev) => {
    if (state.byProject[projectId] === prev.byProject[projectId]) return;
    syncMarkedFrame();
  });

  const unsubUi = useUiStore.subscribe((state, prev) => {
    if (state.agentContext === prev.agentContext && state.draftOwner === prev.draftOwner) return;
    syncSelectedRange();
  });

  const unsubPlayer = usePlayerStore.subscribe((now, was) => {
    if (stopped) return;
    if (now.playing) {
      cancelPosition();
      return;
    }
    if (was.playing && !now.playing) {
      if (now.scrubGesture) schedulePosition();
      else flushPositionSoon();
      return;
    }
    if (now.time !== was.time || now.seeks !== was.seeks || now.scrubGesture !== was.scrubGesture) {
      schedulePosition();
    }
  });

  const unsubCut = useShownCutStore.subscribe(() => handleTargetChange());

  const handle: SyncHandle = {
    stop() {
      if (stopped) return;
      stopped = true;
      cancelMarkedFrame();
      cancelSelectedRange();
      cancelPosition();
      unsubMarks();
      unsubUi();
      unsubPlayer();
      unsubCut();
      if (activeSyncs.get(projectId) === handle) activeSyncs.delete(projectId);
    },
    onTargetChanged: handleTargetChange,
  };

  activeSyncs.set(projectId, handle);

  // Sync any existing picture marks or selected range present when the project opens.
  syncMarkedFrame();
  syncSelectedRange();

  return () => handle.stop();
}
