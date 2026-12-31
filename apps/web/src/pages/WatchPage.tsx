import { createPortal } from "react-dom";
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";
import type { ThreadEdit } from "@scarlet/shared";
import { isPlayableMedia, timelineDuration, type Change, type MediaAsset, type TimeRange, type Timeline } from "@scarlet/timeline";
import { playbackArrowTime, blurOnPointerClick, handleCutArrow, isComposing, isInEditableElement, matchStepShortcut, useHotkeys } from "../lib/hotkeys";
import { isMacPlatform, matchesShortcut } from "../stores/shortcuts";
import { canPlayOriginal, isPreparingMedia } from "../lib/upload";
import { PageCovered } from "../lib/pageVisibility";
import { useImportCount } from "../components/media/UploadDropzone";
import { pauseForScrub, player, type ScrubRelease } from "../lib/player";
import { LIVE_AHEAD_GUARD_SECONDS, planLiveEditTransition } from "../lib/liveEditUpdate";
import { playbackLog } from "../lib/playbackLog";
import type { JoinClock } from "../lib/joinClock";
import type { ExpandedCut } from "../lib/expandedCut";
import type { TimelineDisplayClock } from "../lib/timelineDisplayClock";
import { activeDevice, api, IS_MOCK } from "../lib/client";
import { usePlayerStore } from "../stores/player";
import { selectRender, useProjectStore } from "../stores/project";
import { hasHeldBackUpdate, holdFrameForResync, registerLivePlayer, setLiveFileWaiting, useCaughtUpStore, useShownCut } from "../stores/shownCut";
import { CaughtUpOnMonitor, clearMonitorNotice, notifyMonitor } from "../components/player/CaughtUp";
import { UndoNotice } from "./simple/ReviewCards";
import { PictureMarks, PictureMarkTools, toggleMarking } from "../components/player/PictureMarks";
import { VersionSwitcher } from "../components/shell/VersionSwitcher";
import { ReviewTransportContext } from "../components/review/ReviewTransport";
import { ProjectInfoPill } from "../components/shell/ProjectInfoPill";
import { ProjectDeskContext } from "../components/shell/ProjectDeskContext";
import { editTargetAt, markedRangeOf, momentPicker, useUiStore, type AgentContext, type MarkedRange } from "../stores/ui";
import { FullscreenIcon } from "../components/ui/MovingIcon";
import { Icon } from "../components/ui/primitives";
import { CachedVideo } from "../components/player/CachedVideo";
import { MonitorPlayback, PlayerTime } from "../components/player/MonitorPlayback";
import { MonitorLoadOverlay } from "../components/player/MonitorLoadOverlay";
import { useReturnPicture } from "../components/player/useMonitorPicture";
import { useCutAudio } from "../components/player/useCutAudio";
import { timelineHdr, useMonitorCache } from "../components/player/hdrPreview";
import { CutStream } from "../components/player/CutStream";
import { Player } from "../components/player/Player";
import { cutFrameUrl, firstVideoPoster, interactiveFrameUrl, scrubFrameUrl } from "../components/review/thumbs";
import { EditBeforePreview, useEditBefore, type BeforePlayback } from "../components/review/EditBeforePreview";
import { useApprovalComparison } from "../components/review/SideBySideComparison";
import { useUnseenMarks, type ReviewHistory } from "../components/review/reviewHistory";
import { ReviewBar } from "../components/review/ReviewBar";
import type { ReviewBarMark } from "../components/review/reviewBarMarks";
import type { TimelineCue } from "../components/review/TimelineActivity";
import { PlayerTimeline, type CutAdjustOptions, type TimelineDot, type TimelineGap } from "../components/review/TimelineScrubber";
import { BeforeToggle } from "../components/review/BeforeToggle";
import type { CutPlaybackWindow, PreparedCut } from "../components/review/usePrepareNextCut";
import { FramingPreview } from "../components/review/FramingPreview";
import { useNotePositions } from "../lib/useNotePositions";
import type { ProgressFocus } from "../components/player/SimpleProgress";
import type { MarkedFrame } from "../stores/pictureMarks";
import { inFullScreen } from "./simple/types";
import { editFocus } from "../lib/editKind";
import { failureReason } from "../lib/threads";
import { editPlaybackRange } from "../lib/editPlaybackRange";
import { momentRange } from "../lib/editMoments";
import { editKey } from "../lib/keptEdits";
import { MuteButton } from "./watch/MuteButton";
import { MAX_RATE, MIN_RATE, PlaybackSpeed, RATE_STEP, playOrSpeedUp, stepPlaybackRate, toggleFastPlaybackRate } from "./watch/PlaybackSpeed";
import { ImportPreview } from "./watch/ImportPreview";
import { CutSide, SelectedCutFrame } from "./watch/SelectedCutFrame";

const noop = () => {};
const documentVisible = () => !document.hidden;
const onVisibility = (read: () => void) => {
  document.addEventListener("visibilitychange", read);
  return () => document.removeEventListener("visibilitychange", read);
};

// Both timelines read the movie's seek index. A quick visit to a drawer should not tear down
// and reopen both decoders. Never open a new file behind a drawer or hold one indefinitely.
function useHoverFile(url: string | undefined, active: boolean, canHold: boolean) {
  const [held, setHeld] = useState(active ? url : undefined);
  const file = active || (canHold && held === url) ? url : undefined;
  useEffect(() => {
    if (active || !file) {
      setHeld(file);
      return;
    }
    const release = window.setTimeout(() => setHeld(undefined), 5000);
    return () => window.clearTimeout(release);
  }, [active, file]);
  return file;
}

/** The edit or call that's open on the player, and how the page steps to another. */
interface ThreadTimelineView {
  threadId?: string;
  edits: ThreadEdit[];
  selected?: ThreadEdit;
  /** The moment of a pass's list that's open, led by `selected`: it plays across all of its edits. */
  selectedMoment?: { edits: ThreadEdit[] };
  originalChange?: Change;
  cutReview?: { cuts: ThreadEdit[] };
  framing?: { beforeVersion: string; cue?: number };
  request: number;
  checkIndex?: number;
  paused?: boolean;
  loading?: boolean;
  error?: string;
  retry(): void;
  choose(edit: ThreadEdit): void;
  clear(): void;
}

interface PreviewProps {
  threadView?: ThreadTimelineView;
  workingCache: ReturnType<typeof useMonitorCache>;
  draftVersion?: string;
  draft?: Timeline;
  draftFile?: string;
  draftFailed?: boolean;
  openingJoin?: boolean;
  cutLoadError?: { message: string; reason?: string; retry?(): void };
  onRetryDraft(): void;
  source?: MediaAsset;
  hasCut: boolean;
  autoPlaySource: boolean;
  change?: Change;
  spot: number;
  approval?: boolean;
  /**
   * The editor's presses that play the change, counted: the line that opens a suggestion says it plays it, as an edit's
   * row plays its edit. Each press plays it once from where it begins, as soon as its version is up. A change that
   * comes back on screen by itself, after an apply that was refused, stays paused.
   */
  playChange?: number;
  active: boolean;
  onMedia(): void;
  /**
   * The simple workspace: the picture, a thin progress line and Before/After only.
   * compareHost puts an applied edit's Before/After in its card's row of controls.
   * It is null while the panel mounts, so the toggle waits for it instead of showing in the old row.
   * `above` sits right on top of the timeline, as the card for the edit on screen.
   * `gaps` marks footage other cuts took out, and `onGap` takes a click into one the playing side can't play.
   */
  simple: { cutPlayback?: { key: string; start: number; side: "before" | "after"; beforeFile?: string; afterFile?: string; beforeWindow?: CutPlaybackWindow; afterWindow?: CutPlaybackWindow };
    nextCutPlayback?: PreparedCut;
    markReview?: MarkedFrame["review"];
    marks: TimelineDot[];
    activity?: readonly TimelineCue[];
    typedTimes?: number[];
    seekFromMessage?: Ref<(time: number) => void>;
    /** A word picked in the Transcript, and whether to play from it. */
    seekFromTranscript?: Ref<(time: number, play?: boolean) => void>;
    /** Changes each time the editor asks to see the whole timeline. */
    fit?: number;
    focus?: ProgressFocus; label?: string; compareHost?: HTMLElement | null; above?: ReactNode;
    /** A heading sits above the player (Notes mode) and already owns the window's top drag row. */
    hasTopHeader?: boolean;
    /** In the timeline's bottom row: why the last ⌘Z couldn't take its step back. */
    foot?: ReactNode;
    gaps?: TimelineGap[]; skippedRanges?: TimeRange[]; onGap?(gap: TimelineGap, time: number): void;
    /** Footage After steps over while an edit that isn't a cut plays: the cuts of calls still waiting, as staged. */
    passageSkips?: TimeRange[];
    /** A click inside the shaded passage, when the playing side steps over it. */
    onBand?(time: number): void;
    /** Hover-only edge drag on an open cut's band. */
    cutAdjust?: CutAdjustOptions;
    /** Timeline navigation offers the point to the composer. N attaches it explicitly. */
    onPick?(point: AgentContext, how: "seek" | "n" | "pause" | "add"): void;
    /** A stretch marked on the timeline's ruler for the message being written, or none once it is taken off there. */
    onRange?(range: MarkedRange | undefined, byKey?: boolean): void;
    /** The chosen edit is about to play on another version: don't start its passage on this one meanwhile. */
    holdPassage?: boolean;
    /** Passage a pending check asks the editor to see on the working cut. */
    reviewRange?: TimeRange;
    /** A section the editor jumped to from Scarlet's question, to play once on the working cut. */
    questionPassage?: { key: string; range: TimeRange };
    /** Full range and earliest change when a continuous B-roll section combines multiple edits into one line item. */
    editSection?: { range: TimeRange; beforeChange?: Change };
    /**
     * The edit whose listen the editor has started, shared with the page's own listen of a cut. An edit that was a cut
     * until its revision landed, or becomes one, is taken up as it was instead of started again.
     */
    heard?: { current: string | undefined };
    /** Set while Scarlet opens again, at launch, what was open at the last quit: that passage is shown and not played. */
    quiet?: { current: boolean };
    /** Called after switching, creating, or deleting a video version. */
    onVersionSwitched?(): void;
    /**
     * The Versions menu is offered over the picture: from the moment a video has loaded in the project, which is its
     * first version, whether the edit or that footage is on screen. Not while a clip chosen in Media plays.
     */
    versions?: boolean;
    /** Over the picture, at the foot of it: a word that something the editor did just happened, such as a note saved. */
    notice?: ReactNode;
    /** Translates displayed-timeline times to the working video's clock when showing an earlier version with cuts expanded. */
    displayClock?: TimelineDisplayClock;
    reviewHistory?: ReviewHistory;
    /** Only show review marks on the working video's clock. Every preview has a scrubber. */
    reviewMarks?: ReviewBarMark[];
    locatingReviewMarks?: boolean;
    expandedCut?: ExpandedCut };
  /**
   * Play this rendered version instead, through `clock`, while everything on screen stays on the version shown.
   * Its joins are inside the rendered media, so a cut sounds exactly as it will. `file` is its saved preview, when
   * it has one; the caller finds that out first, so the player that goes up is the one the listen stays on.
   */
  joined?: { version: string; timeline: Timeline; clock: JoinClock; file?: string; cache?: string };
}

/** How far past a click after an edit's passage the stretched passage plays. */
const REACH_AFTER_SECONDS = 2;
/** How long the full-screen controls and pointer stay up after the pointer stops moving. */
const FULLSCREEN_IDLE_MS = 2000;

export function CutPreview({ threadView, workingCache, draftVersion, draft, draftFile, draftFailed, openingJoin, cutLoadError, onRetryDraft, source, autoPlaySource, hasCut, change, spot, approval = false, playChange, active,
  onMedia, simple, joined }: PreviewProps) {
  const current = useProjectStore(useShallow(s => {
    if (!s.current) return null;
    const { id, project, media, notes, versions, renderSettingsRevision, headError } = s.current;
    return { id, project, media, notes, versions, renderSettingsRevision, headError };
  }))!;
  // The working cut on screen, which holds while the video plays (`useShownCut`). Anything sent goes by `project.head`.
  const shownCut = useShownCut();
  const pendingImports = useImportCount(current.id);
  const cut = hasCut && !source && !draftVersion;
  const hasPreview = !!(source || cut || change || draftVersion);
  const videoDuration = usePlayerStore((s) => s.duration);
  const playing = usePlayerStore((s) => s.playing);
  const playbackReady = usePlayerStore((s) => s.playbackReady);
  const covered = useContext(PageCovered);
  const { id: routeProject } = useParams();
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const emptyBase = change && (change.fromVersion === change.toVersion ||
    (shownCut.timeline?.version === change.fromVersion && !hasCut) ||
    current.versions?.some(v => v.version === change.fromVersion && v.duration === 0));
  const approvalChange = useApprovalComparison(approval && !emptyBase ? change : undefined, spot);
  const comparisonChange = approval ? approvalChange : change;
  const pair = (comparisonChange ?? change)?.renders[spot];
  const [rejectedOriginal, rejectOriginal] = useState<string>();
  const head = cut ? shownCut.head : null;
  const playable = !openingJoin && (draftVersion ? !!draft : source ? source.id !== rejectedOriginal || isPlayableMedia(source) : !!head);
  const stage = useRef<HTMLElement>(null);
  const monitor = useRef<HTMLDivElement>(null);
  const applyingEdits = useCaughtUpStore(s => !!s.caughtUp?.frame);
  const cacheVersion = draftVersion ?? head ?? undefined;
  const cacheSource = source?.kind === "video" ? source.id : undefined;
  const selectedCache = useMonitorCache(current.project, current.media, draftVersion ? draft : undefined, {
    version: draftVersion, source, automatic: !!cacheSource && active, settingsRevision: current.renderSettingsRevision,
  });
  const { cache, hdr } = cut ? workingCache : selectedCache;
  const comparisonPreview = !!joined || !!(!source && simple.cutPlayback);
  const hdrUrl = !comparisonPreview ? hdr?.url : undefined;
  const standardUrl = hdr?.enabled ? undefined : cache?.url;
  const displayedTimeline = draftVersion ? draft : shownCut.timeline?.version === head ? shownCut.timeline : null;
  const missingTimeline = !!cacheVersion && !displayedTimeline;
  const timelineFailed = draftVersion ? draftFailed : !!current.headError;
  const previewStrip = useMemo(() => {
    // The new head can arrive before its timeline. Its individual frames are still unknown during that read.
    if (missingTimeline) return timelineFailed ? undefined : null;
    if (!cacheVersion || cacheSource || IS_MOCK) return undefined;
    if (hdr?.enabled) return undefined; // Draw tone-mapped source frames while the player uses 10-bit video.
    if (!cache) return null;
    return cache.renderId ? { id: cache.renderId, version: cacheVersion, fps: current.project.settings.fps } : undefined;
  }, [missingTimeline, timelineFailed, cacheVersion, cacheSource, cache, hdr?.enabled, current.project.settings.fps]);
  // A pass saves a new working cut every few seconds, and its timeline is read a moment after its head arrives. Until it
  // is, the timeline's lanes keep the working cut they drew instead of being built again for a gap: on 2026-11-21 that
  // gap rebuilt them as often as the saves did, and a busy engine never filled them.
  const lastLanes = useRef<{ projectId: string; branch?: string; timeline: Timeline; strip: typeof previewStrip }>(undefined);
  const heldLanes = cut && missingTimeline && !timelineFailed
    && lastLanes.current?.projectId === current.id && lastLanes.current?.branch === shownCut.branch ? lastLanes.current : undefined;
  const laneTimeline = displayedTimeline ?? heldLanes?.timeline ?? null;
  const laneStrip = heldLanes ? heldLanes.strip : previewStrip;
  useLayoutEffect(() => {
    if (cut && displayedTimeline) lastLanes.current = { projectId: current.id, branch: shownCut.branch, timeline: displayedTimeline, strip: previewStrip };
  }, [cut, displayedTimeline, previewStrip, current.id, shownCut.branch]);
  const settings = current.project.settings;
  const formatKey = `${settings.width}x${settings.height}@${settings.fps}`;
  const branchKey = shownCut.branch ?? "main";
  interface LockedLiveFile {
    projectId: string;
    branch: string;
    formatKey: string;
    settingsRevision?: number;
    url: string;
    hdr: boolean;
    baseTimeline: Timeline;
    latestTimeline: Timeline;
    clockShift: number;
    validUntil: number;
    warned: boolean;
  }
  const [lockedFile, setLockedFile] = useState<LockedLiveFile>();
  const lockedFileRef = useRef<LockedLiveFile>(undefined);
  const rawLockedFile = lockedFile ?? lockedFileRef.current;
  const activeLockedFile = rawLockedFile
    && cut && !draftVersion && !source && !joined && !simple.cutPlayback
    && rawLockedFile.projectId === current.id
    && rawLockedFile.branch === branchKey
    && rawLockedFile.formatKey === formatKey
    ? rawLockedFile : undefined;
  const readyUrl = joined ? joined.file ?? (IS_MOCK ? api.renderFileUrl(joined.version) : undefined)
    : hdrUrl ?? standardUrl ?? (draftVersion ? draftFile : undefined) ?? (IS_MOCK && draftVersion && draft ? api.renderFileUrl(draftVersion) : undefined);
  const selection = joined ? `joined:${joined.version}` : JSON.stringify([source?.id ?? cacheVersion, hdr?.enabled, comparisonPreview]);
  const displayed = useRef<{ selection?: string; url?: string; cut?: boolean; branch?: string; hdrEnabled?: boolean; comparisonPreview?: boolean }>(undefined);
  // A cache completing in the background must not replace a running decoder mid-sentence,
  // including across seamless live edits that keep the active CutStream or locked preview file rolling.
  const previous = displayed.current;
  const keepLiveStream = cut && !draftVersion && !source && !joined && !simple.cutPlayback && playing
    && !!previous?.cut && !previous.url && previous.branch === branchKey
    && previous.hdrEnabled === hdr?.enabled && !previous.comparisonPreview && !comparisonPreview;
  const fullVideoUrl = activeLockedFile ? activeLockedFile.url
    : keepLiveStream ? undefined
    : playing && previous && previous.selection === selection && (cacheSource || !previous.url)
      ? previous.url : readyUrl;
  const showingHdr = activeLockedFile ? activeLockedFile.hdr : (!!hdrUrl && fullVideoUrl === hdrUrl);
  useLayoutEffect(() => {
    displayed.current = { selection, url: fullVideoUrl, cut: cut && !draftVersion && !source && !joined && !simple.cutPlayback, branch: branchKey, hdrEnabled: hdr?.enabled, comparisonPreview };
  }, [selection, fullVideoUrl, cut, draftVersion, source, joined, simple.cutPlayback, branchKey, hdr?.enabled, comparisonPreview]);
  // Which player is on screen and why. A change here swaps the video element, which is a flicker if it happens mid-listen.
  const shownBy = openingJoin ? "join-opening" : fullVideoUrl ? "file" : joined ? "joined-stream" : draftVersion ? draft ? "version-stream" : "version-opening" : "player";
  const cacheState = cache?.state, joinedCacheState = joined?.cache;
  useEffect(() => {
    playbackLog("monitor", { shows: shownBy, selection, file: fullVideoUrl?.split("?")[0]?.split("/").slice(-2).join("/"), version: draftVersion, joined: joined?.version,
      cache: cacheState, joinedCache: joinedCacheState, heldFile: fullVideoUrl !== readyUrl || undefined, playing: usePlayerStore.getState().playing, at: usePlayerStore.getState().time });
  }, [shownBy, selection, fullVideoUrl, readyUrl, draftVersion, joined?.version, cacheState, joinedCacheState]);
  const [decodedSource, setDecodedSource] = useState<{ id: string; aspect: number }>();
  const sourceAspect = source?.width && source.height ? source.width / source.height
    : decodedSource && decodedSource.id === source?.id ? decodedSource.aspect : undefined;
  const pictureAspect = sourceAspect ?? settings.width / settings.height;
  // Older imports may have no stored picture size. Use the selected source's own decoder as soon as it has it.
  const readSourceSize = source?.kind === "video" && (!source.width || !source.height)
    ? (event: React.SyntheticEvent<HTMLDivElement>) => {
      const video = event.target;
      if (video instanceof HTMLVideoElement && video.videoWidth && video.videoHeight) {
        const aspect = video.videoWidth / video.videoHeight;
        setDecodedSource(previous => previous?.id === source.id && previous.aspect === aspect ? previous : { id: source.id, aspect });
      }
    } : undefined;
  const cutDuration = useMemo(() => cut && shownCut.timeline ? timelineDuration(shownCut.timeline) : 0, [cut, shownCut.timeline]);
  const proposedDuration = useMemo(() => draft ? timelineDuration(draft) : 0, [draft]);
  const duration = draftVersion ? proposedDuration : source?.duration || cutDuration || videoDuration;
  const fps = source?.fps || settings.fps;
  const lastFrame = Math.max(0, (Math.ceil(duration * fps - 1e-6) - 1) / fps);
  const reviewCut = !source ? simple.cutPlayback : undefined;
  const visible = useSyncExternalStore(onVisibility, documentVisible);
  const allowStandby = active && visible && !current.project.mediaPaused;
  // Retain the selected cut's edited decoder when switching to its original footage. Only the
  // active side owns the transport. Park the other at the lead-in so a replay needn't seek.
  type EditedSide = { joined: NonNullable<PreviewProps["joined"]>; url?: string };
  const comparison = useRef<{ key: string; revision?: number; before?: PreparedCut["before"]; after?: EditedSide }>(undefined);
  // Before the first call opens the queued preview can warm its decoder without taking the working transport.
  const canWarmNext = allowStandby && !source && (!playing || (!!reviewCut && playbackReady));
  const nextCut = canWarmNext ? simple.nextCutPlayback : undefined;
  // Keep the silent clock across panels, including the jump from Media to a playing
  // file in Notes. A hidden window still releases it, and idle time still counts.
  useCutAudio({ visible, active, review: allowStandby && !!reviewCut, preparing: !!nextCut });
  const pairKey = reviewCut?.key ?? nextCut?.key;
  const revision = current.renderSettingsRevision;
  const upcoming = useRef<{ revision?: number; plan: PreparedCut }>(undefined);
  const nextSelected = nextCut?.key === pairKey ? nextCut : upcoming.current?.plan.key === pairKey &&
    upcoming.current?.revision === revision ? upcoming.current?.plan : undefined;
  useLayoutEffect(() => { upcoming.current = nextCut && { revision, plan: nextCut }; }, [revision, nextCut]);
  const held = comparison.current?.key === pairKey && comparison.current?.revision === revision ? comparison.current : undefined;
  const beforeMedia = nextSelected?.before ?? held?.before;
  const currentAfter = reviewCut && joined ? joined : nextSelected?.after;
  const currentAfterUrl = reviewCut && joined ? reviewCut.afterFile ?? fullVideoUrl : nextSelected?.after.file;
  const editedSide = currentAfter ? { joined: currentAfter, url: currentAfterUrl } : held?.after;
  useLayoutEffect(() => {
    comparison.current = pairKey ? { key: pairKey, revision, before: beforeMedia, after: editedSide } : undefined;
  }, [pairKey, revision, beforeMedia, editedSide?.joined, editedSide?.url]);
  const pairTimeline = beforeMedia?.timeline ?? displayedTimeline;
  const pausedForJoin = !!openingJoin || (reviewCut?.side === "after" && !joined);
  const showBefore = reviewCut?.side === "before" && !pausedForJoin;
  const showAfter = reviewCut?.side === "after" && !pausedForJoin;
  const paired = reviewCut && pairTimeline && (showBefore || showAfter);
  const leadIn = reviewCut?.start ?? nextSelected?.before.start;
  const knownBeforeUrl = reviewCut?.beforeFile ?? beforeMedia?.file;
  const originalUrl = knownBeforeUrl ?? (reviewCut?.side === "before" ? fullVideoUrl : pairTimeline?.version === cacheVersion
    ? standardUrl ?? (IS_MOCK && draftVersion ? api.renderFileUrl(draftVersion) : undefined) : undefined);
  // The normal card opens on After. Keep just that decoder for the next decision while the
  // current comparison is ready. Its keyed layer becomes the selected layer on Down/Approve/Keep.
  const layers = [];
  // Prefer the exact decoder parked for this cut. On a jump elsewhere in the same
  // video, seek the open stream or whole file instead of throwing away its buffer.
  // A short audition file belongs only to its own cut, even on the same version.
  const afterWindow = reviewCut?.afterWindow ?? nextSelected?.after.window;
  const previousLayers = useRef<{ key: string; layer: string; playing: boolean; media?: string; shared: boolean }[]>([]);
  const selected = previousLayers.current.find(l => l.key === pairKey);
  const media = editedSide && (editedSide.url || !afterWindow)
    ? JSON.stringify([current.id, revision, formatKey, editedSide.joined.version, editedSide.url]) : undefined;
  const reusable = media ? previousLayers.current.find(l => l.media === media) : undefined;
  const pairLayer = selected?.layer ?? reusable?.layer ?? pairKey;
  if (pairKey && pairLayer && pairTimeline && leadIn !== undefined) {
    layers.push({ key: pairKey, layer: pairLayer, before: pairTimeline, beforeUrl: originalUrl, beforeWindow: reviewCut?.beforeWindow ?? beforeMedia?.window,
      edited: editedSide, afterWindow, leadIn, showBefore, showAfter });
  }
  // A whole file is already seekable. A separate stream can still warm a distant
  // section without moving the open decoder away from the current listen.
  if (reviewCut && nextCut && nextCut.key !== pairKey && !(editedSide?.url && nextCut.after.file === editedSide.url && nextCut.after.version === editedSide.joined.version)) {
    const layer = nextCut.key === pairLayer ? `standby ${nextCut.key}` : nextCut.key;
    layers.push({ key: nextCut.key, layer, edited: { joined: nextCut.after, url: nextCut.after.file }, afterWindow: nextCut.after.window, leadIn: nextCut.before.start,
      showBefore: false, showAfter: false });
  }
  // A caption uses the working file directly. A cut often uses that very file for After,
  // with a different clock. Keep it in one slot across both views, parked on Before.
  const shared = selected?.playing ? selected.shared : editedSide?.url === workingCache.cache?.url;
  const workingAfter = paired && shared && editedSide?.url && editedSide.joined.version === shownCut.head ? editedSide : undefined;
  const parkedAt = workingAfter && !showAfter && leadIn !== undefined ? workingAfter.joined.clock.toMedia(leadIn) : undefined;
  const parked = parkedAt !== undefined;
  const monitorFile = paired ? (showAfter || allowStandby ? workingAfter?.url : undefined) : openingJoin ? undefined : fullVideoUrl;

  // CutSide locks its source for the duration of the listen. A file finishing
  // in the background doesn't change which decoder we can reuse.
  const drawnLayers = layers.map(({ key, layer, showAfter }) => ({
    key, layer, playing: showAfter, shared: showAfter && !!workingAfter, media: showAfter ? (selected?.playing ? selected.media : media) : undefined,
  }));
  useLayoutEffect(() => { previousLayers.current = drawnLayers; });
  // A joined audition can play a different file with gaps skipped. Hovering
  // samples the version drawn on the timeline, including footage in those gaps.
  const originalHoverUrl = source?.kind === "video" && source.id !== rejectedOriginal && canPlayOriginal(source)
    ? api.mediaFileUrl(source.id) : undefined;
  const hoverFile = cacheSource || (!source && displayedTimeline) ? (showingHdr ? hdrUrl : standardUrl ?? originalHoverUrl) : undefined;
  const hoverVideoUrl = useHoverFile(visible ? hoverFile : undefined, active, !covered && !current.project.mediaPaused);
  const hoverVideo = hoverVideoUrl ? { url: hoverVideoUrl, lastFrame } : undefined;
  const expandedCut = source ? undefined : simple.expandedCut;
  const frameAt = useCallback((t: number, exact?: boolean) => {
    if (expandedCut) {
      if (t >= expandedCut.band.start && t < expandedCut.band.end)
        return cutFrameUrl(current.project, expandedCut.before, expandedCut.toBefore(t), exact);
      t = expandedCut.toMedia(t);
    }
    const at = Math.min(t, lastFrame);
    return source ? scrubFrameUrl(source, null, current.media, at, exact)
      : cutFrameUrl(current.project, laneTimeline, at, exact);
  }, [source, current.project, laneTimeline, current.media, lastFrame, expandedCut]);
  const beforeRender = useProjectStore(s => selectRender(s.current, pair?.before));
  const applied = change?.state === "approved" && (change.appliedVersion ?? change.toVersion) === shownCut.head;
  const missingBefore = !applied && !pair?.beforeRange && !beforeRender ? pair?.before : null;
  useEffect(() => { if (missingBefore) void useProjectStore.getState().ensureRender(missingBefore); }, [missingBefore]);
  const editRange = (!approval && !draftVersion && !applied ? pair?.beforeRange ?? beforeRender?.range : undefined) ?? pair?.range ?? change?.ranges[spot];
  const editStart = approval ? (approvalChange ?? change)?.ranges[spot]?.start ?? editRange?.start ?? 0 : editRange?.start;
  const beforeShown = useRef(false);
  const beforeClip = useRef<BeforePlayback>(null);
  // A point picked on the timeline while Before plays leaves Before for After there, and the passage is stretched to
  // reach it, so the editor stays on the edit and its zoomed timeline. Choosing an edit again resets it.
  const [reach, setReach] = useState<{ request: number; range: TimeRange; at: number; playing: boolean; edit: string; spot: number; original: TimeRange }>();
  const selectedForReach = threadView?.selected;
  const reached = reach && selectedForReach && reach.request === threadView.request && reach.edit === selectedForReach.changeId
    && reach.spot === selectedForReach.spot && reach.original.start === selectedForReach.range.start
    && reach.original.end === selectedForReach.range.end ? reach : undefined;
  const shownPassage = useRef<TimeRange>(undefined);
  const seekFull = useCallback((t: number, play = false) => {
    const selected = threadView?.selected;
    const range = shownPassage.current;
    const at = Math.min(t, lastFrame);
    // Before plays its own clip, which runs the edit's passage and nothing past it. A point picked inside the passage,
    // on the timeline or by a skip with ← →, moves that clip and the edit stays on Before. Anywhere else, or until the
    // clip has opened, there is nothing of Before to show: the point is on After, which carries on as the clip was.
    // A reframe's Before is a still of the moment the playhead is on, so it stays on the side it was on.
    const onBefore = !!selected && beforeShown.current;
    if (onBefore && beforeClip.current?.seek(at)) {
      if (play) beforeClip.current.play();
      return;
    }
    if (onBefore && selected && range) {
      setBeforeOf(undefined);
      notifyMonitor("Switched to After", "outside Before clip");
      setReach({ request: threadView.request, at, edit: selected.changeId, spot: selected.spot, original: selected.range,
        playing: play || !!beforeClip.current?.playing(),
        range: { start: Math.min(range.start, at), end: Math.min(lastFrame, Math.max(range.end, at + REACH_AFTER_SECONDS)) } });
      return;
    }
    // On After a point anywhere is a plain seek, so it can be scrubbed: the edit's passage stops once at its end, and
    // from a point the editor picks it plays on until they pause it, as a cut does. The arrows and the timeline are
    // the player's all the same, and only Esc closes the edit. A version that is still being read has no length yet,
    // while the Transcript has the video's words to pick from.
    player.seek(duration > 0 ? Math.min(t, lastFrame) : t, true);
    if (draft || cut) player.prepare();
    if (play) player.play();
  }, [threadView, draft, cut, duration, lastFrame]);
  useImperativeHandle(simple.seekFromMessage, () => (time: number) => {
    if (active && playable) seekFull(time);
  }, [active, playable, seekFull]);
  useImperativeHandle(simple.seekFromTranscript, () => seekFull, [seekFull]);
  // A drag on the timeline pauses what is playing until it ends. On Before that is the earlier version's clip. It is
  // held before the player is: the player's pause reaches the clip too, and would leave it stopped.
  const scrubStart = useCallback((gesture: AbortSignal) => {
    const held = beforeShown.current ? beforeClip.current?.scrub() : undefined;
    const release = pauseForScrub(gesture, fps);
    if (!held) return release;
    return (how?: ScrubRelease) => {
      release(how);
      // A drag that left the edit's passage ends on After, which goes on as the clip would have: playing if the clip
      // was, or had played to the passage's end and stopped there.
      if (beforeShown.current) held.carryOn();
      else if (held.playing) player.play();
    };
  }, [fps]);
  const [selectedTime, setSelectedTime] = useState<number>();
  const atSelectedFrame = usePlayerStore(s => selectedTime !== undefined && Math.abs(selectedTime - s.time) < 0.5 / fps);
  useLayoutEffect(() => { setSelectedTime(undefined); }, [cacheVersion, source?.id, shownCut.branch]);
  const monitorTimeline = joined?.timeline ?? displayedTimeline;
  // Use the same URL as the poster and loading overlay so all three share one in-flight frame.
  const selectedFrameUrl = useMemo(() => selectedTime === undefined ? undefined
    : interactiveFrameUrl(cutFrameUrl(current.project, monitorTimeline, joined?.clock.toMedia(selectedTime) ?? selectedTime, true, true)),
  [current.project, monitorTimeline, joined?.clock, selectedTime]);
  const selectTime = (time: number, how: "seek" | "n" | "pause" | "add" = "seek") => {
    const at = Math.min(time, lastFrame);
    if (!source) setSelectedTime(at);
    // The point is on the timeline the player is on, which is the one before while the edit's new timeline is read.
    const point = editTargetAt(at, draftVersion ?? shownCut.timeline?.version ?? shownCut.head ?? undefined, displayedTimeline, source?.id);
    simple.onPick?.(point, how);
  };
  // The overview stays on the finished video's clock while the detailed lanes can include removed footage.
  const assetColor = useUiStore(s => s.reviewBarAssetColor);
  // Keep both controls on the same project and mix. Saves update the bar in place.
  const timelineSubject = JSON.stringify([
    activeDevice, current.id, source ? ["file", source.id] : shownCut.branchId ? ["version", shownCut.branchId] : ["name", branchKey],
  ]);
  // A raw file or independent draft has its own frames. Only mapped reviews need
  // the working video's frames instead of those in the detailed lanes.
  const workingOverview = cut || !!simple.displayClock || !!expandedCut;
  const overviewDuration = simple.displayClock?.duration ?? duration;
  const overviewLastFrame = Math.max(0, (Math.ceil(overviewDuration * fps - 1e-6) - 1) / fps);
  const overviewFrame = useCallback((t: number, exact?: boolean) =>
    cutFrameUrl(current.project, shownCut.timeline, Math.min(t, overviewLastFrame), exact),
  [current.project, shownCut.timeline, overviewLastFrame]);
  const overviewTime = (t: number) => simple.displayClock?.toView(t, usePlayerStore.getState().time) ?? t;
  // A dictation begun with nothing in the message box picks the moment on screen, as N does (`momentPicker`).
  const selectTimeRef = useRef(selectTime);
  selectTimeRef.current = selectTime;
  const canPick = active && playable && duration > 0 && !!simple.onPick;
  useEffect(() => {
    if (!canPick) return;
    const pick = () => { selectTimeRef.current(usePlayerStore.getState().time, "n"); return true; };
    momentPicker.pick = pick;
    return () => { if (momentPicker.pick === pick) momentPicker.pick = undefined; };
  }, [canPick]);

  // The stretch marked for the message in the box, drawn while the timeline is the one it was marked on.
  const markedRange = useUiStore(s => markedRangeOf(s.agentContext));
  const rangeVersion = draftVersion ?? shownCut.timeline?.version ?? shownCut.head ?? undefined;
  const shownRange = markedRange && markedRange.version === rangeVersion && markedRange.mediaId === source?.id
    ? markedRange : undefined;
  const markRange = (range: MarkedRange | undefined, byKey?: boolean) => {
    if (!range) return simple.onRange?.(undefined);
    const point = editTargetAt(range.start, rangeVersion, displayedTimeline, source?.id);
    simple.onRange?.({ ...range, version: rangeVersion, mediaId: source?.id, clipIds: point.clipIds }, byKey);
  };

  useEffect(() => { if (!active) player.pause(); }, [active]);

  // The press that last played the change.
  const playedChange = useRef(playChange);
  useLayoutEffect(() => {
    if (editStart === undefined) return;
    player.pause();
    player.seek(editStart, false);
    // A press waits for the change's version to be up, then plays it once. Anything else that brings the change up
    // again finds the press already spent, and leaves it paused.
    if (!playable) return;
    const pressed = playChange !== playedChange.current;
    playedChange.current = playChange;
    if (pressed && active) player.play();
  }, [change?.id, spot, editStart, draft?.version, playChange]);

  const framing = threadView?.framing;
  const cutReview = threadView?.cutReview;
  const selectedEdit = threadView?.selected;
  // A moment of a pass's list (or a combined continuous B-roll section) plays across all of its edits, once.
  const selectedMoment = threadView?.selectedMoment;
  const sectionRange = simple.editSection?.range;
  const selectedRange = selectedMoment ? momentRange(selectedMoment) : sectionRange ?? selectedEdit?.range;
  const selectedPassage = selectedEdit && (!selectedEdit.beforeCut && selectedEdit.at === undefined
    ? editPlaybackRange(selectedRange!, duration) : selectedEdit.range);
  const originalChange = simple.editSection?.beforeChange ?? threadView?.originalChange;
  // A marker left for the editor changed nothing in the video, so it has no Before to read.
  const compared = selectedEdit?.marker ? undefined : selectedEdit && sectionRange ? { ...selectedEdit, range: sectionRange } : selectedEdit;
  const original = useEditBefore(current.id, displayedTimeline, compared, compared && originalChange, fps, !!framing, selectedPassage);
  const cutIndex = cutReview && selectedEdit ? cutReview.cuts.indexOf(selectedEdit) : -1;
  // Before belongs to the edit that's open: it holds while that edit is played again from its top, and the next edit
  // opens on After.
  const selectedKey = selectedEdit && editKey(selectedEdit);
  const [beforeOf, setBeforeOf] = useState<string>();
  const before = !!selectedKey && !original.unavailable && beforeOf === selectedKey;
  useLayoutEffect(() => { setBeforeOf(undefined); }, [selectedKey]);
  useLayoutEffect(() => {
    if (threadView?.checkIndex !== undefined) setBeforeOf(undefined);
  }, [threadView?.checkIndex, threadView?.request]);
  // With no edit chosen, a passage stretched by a click outside the last one is gone too.
  // The next edit can carry the same request number, so a stretch left behind would play as its passage.
  useLayoutEffect(() => { if (!selectedEdit) setReach(undefined); }, [selectedEdit]);
  const playingBefore = before && !framing;
  const watchingWorkingVideo = active && !covered && visible && playable && !playingBefore && !framing && !source
    && !showBefore && !pausedForJoin && (showAfter ? joined?.version === shownCut.head : cut);
  const unseenMarks = useUnseenMarks(simple.reviewHistory, simple.reviewMarks, shownCut.timeline,
    watchingWorkingVideo, simple.displayClock?.toDisplay);
  const [expanded, setExpanded] = useState(false);
  const [reviewHost, setReviewHost] = useState<HTMLDivElement | null>(null);
  const [wideMonitor, setWideMonitor] = useState(false);
  const reviewing = !!simple.above && !expanded;
  // Portrait footage can leave a narrow transport even in a wide window.
  useLayoutEffect(() => {
    const node = monitor.current, preview = stage.current;
    if (!reviewing || !node || !preview) return;
    const measure = () => {
      // The frame can be height-limited even when the stage has room on both sides.
      const width = node.clientWidth;
      preview.style.setProperty("--review-picture-width", `${width}px`);
      setWideMonitor(width >= 620);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    return () => {
      observer?.disconnect();
      preview.style.removeProperty("--review-picture-width");
    };
  }, [reviewing]);
  const desk = useContext(ProjectDeskContext);
  const returnToGrid = desk?.returnToGrid;
  // Marks drawn on the picture for the message in the box. M, or a tool over the picture, marks the frame under the
  // playhead.
  const canMark = !!simple.onPick && playable && !playingBefore && !framing && !expanded;
  const markFrame = () => {
    if (!canMark) return;
    const viewTime = Math.min(usePlayerStore.getState().time, lastFrame);
    const time = joined?.clock.toMedia(viewTime) ?? viewTime;
    const picture = source ? api.frameUrl(source.id, time, 1280) : cutFrameUrl(current.project, monitorTimeline, time, true, true);
    const { width, height, fps } = current.project.settings;
    toggleMarking(current.id, { time, version: source ? undefined : monitorTimeline?.version ?? rangeVersion, mediaId: source?.id,
      format: source ? undefined : { width, height, fps }, picture, review: simple.markReview });
  };
  const reviewPassage = selectedEdit && simple.reviewRange && !playingBefore ? editPlaybackRange(simple.reviewRange, duration) : undefined;
  const questionPassage = !selectedEdit && !source && simple.questionPassage ? editPlaybackRange(simple.questionPassage.range, duration) : undefined;
  const passage = simple.holdPassage ? undefined : reached?.range ?? reviewPassage ?? selectedPassage ?? questionPassage;
  useLayoutEffect(() => { shownPassage.current = passage; }, [passage]);
  useLayoutEffect(() => { beforeShown.current = playingBefore; }, [playingBefore]);
  const overlay = playingBefore ? "before-clip" : framing ? "framing" : undefined;
  const overlaid = useRef<string>(undefined);
  useEffect(() => {
    // Before and a framing preview play their own clip over the monitor.
    if (overlay !== overlaid.current) playbackLog("monitor overlay", { shows: overlay ?? "none", edit: selectedEdit?.changeId, at: usePlayerStore.getState().time });
    overlaid.current = overlay;
  }, [overlay, selectedEdit?.changeId]);
  const after = useCallback(() => setBeforeOf(undefined), []);
  // An edit that moves nothing (a level, a title, a reframe) keeps the clock, so its Before sound can be drawn
  // on the same timeline. Both sides share one waveform scale.
  const sameClockBefore = selectedEdit && !selectedEdit.beforeCut && !framing && original.timeline && original.duration != null && duration
    && Math.abs(original.duration - duration) < 1 / fps ? original.timeline : undefined;
  function stepCut(delta: number) {
    const next = cutReview?.cuts[cutIndex + delta];
    if (next) threadView?.choose(next);
  }
  // An edit with no Before to play keeps the pill, dimmed, with the reason on hover. A marker changed nothing, so it has none.
  const editCompare = <BeforeToggle on={before} shortcutActive={active && !simple.holdPassage} unavailable={original.unavailable} toggle={() => {
    player.pause();
    clearMonitorNotice();
    setBeforeOf(before ? undefined : selectedKey);
  }} />;
  // Choosing an edit plays its passage, a reframe or zoom as any other. Anything else that sets the passage up again
  // (a panel closing, a new working edit, the video's length arriving) leaves the playhead where it is, and paused if
  // the editor paused it.
  const played = useRef<{ chosen: string; reached?: typeof reached }>(undefined);
  const openedChosen = useRef<string>(undefined);
  const skipsKey = simple.passageSkips?.map(r => `${r.start}-${r.end}`).join(",");
  useLayoutEffect(() => {
    // An edit goes by its first version: a revision that lands under it is still the passage the editor chose.
    const first = selectedEdit?.previous[0] ?? selectedEdit;
    const chosen = selectedEdit
      ? `${first?.changeId}/${first?.spot}/${threadView?.request}`
      : simple.questionPassage ? `question:${simple.questionPassage.key}` : "";
    // Before plays a clip of its own. Back on After, the passage plays from its top.
    if (!passage || playingBefore) played.current = undefined;
    if (!passage && !playingBefore) openedChosen.current = undefined;
    if (playingBefore && simple.heard) simple.heard.current = undefined;
    if (!passage || !active || !playable || !duration) return;
    // The clip moves the playhead as it plays. The player under it waits, and takes up from the playhead afterwards.
    if (playingBefore) {
      openedChosen.current = chosen;
      return player.lendPlayhead({ pause: () => beforeClip.current?.pause(), playing: () => !!beforeClip.current?.playing() });
    }
    const again = simple.quiet?.current || (played.current ? played.current.chosen === chosen && (!reached || played.current.reached === reached) : !reached && simple.heard?.current === chosen);
    const paused = !again && openedChosen.current !== chosen && !!threadView?.paused;
    openedChosen.current = chosen;
    if (simple.quiet) simple.quiet.current = false;
    played.current = { chosen, reached };
    if (simple.heard) simple.heard.current = chosen;
    if (reached) {
      // The editor picked this point, so it plays on from there until they pause it.
      const release = simple.passageSkips ? player.previewRange(passage, fps, reached.at, again, true, simple.passageSkips)
        : player.previewRange(passage, fps, reached.at, again, true);
      // A drag holds the video paused until it ends, and its release carries on as it was. The store still says
      // "playing" for the moment after the press paused it, so the stretch must not start it under the held pointer.
      if (!again && reached.playing && !usePlayerStore.getState().scrubGesture) player.play();
      return release;
    }
    const stillAt = paused ? passage.start : undefined;
    return simple.passageSkips ? player.previewRange(passage, fps, stillAt, again, false, simple.passageSkips)
      : player.previewRange(passage, fps, stillAt, again);
  }, [threadView?.request, simple.questionPassage?.key, passage?.start, passage?.end, framing?.beforeVersion, playingBefore, selectedEdit?.at, active, playable, fps, selection, duration, reached, skipsKey]);

  // Decode the selected edit's paused frame, including effects and overlays.
  const editedVersion = draft?.version ?? head;
  useLayoutEffect(() => {
    if (active && change && editedVersion) player.prepare();
  }, [active, change?.id, editedVersion, spot]);

  const noteId = params.get("note");
  const linkedNotes = useMemo(() => noteId ? current.notes.filter(n => n.id === noteId) : undefined, [noteId, current.notes]);
  const notePosition = useNotePositions(displayedTimeline, linkedNotes, fps);
  const linkedTime = noteId ? notePosition.times.get(noteId) : undefined;
  // Settings restores a bookmark after the project's old clock has been cleared. Match any retained
  // picture to the same time that will be sought, including a raw clip's independent Notes clock.
  const raw = source && params.get("resumeSource") === source.id ? Number(params.get("sourceTime")) : undefined;
  const tab = desk?.cache?.forProject(current.id);
  const bookmarkTime = noteId ? linkedTime : raw !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : params.get("t");
  useEffect(() => {
    // The outgoing tab can still be on screen while its replacement opens.
    if (covered || (routeProject !== undefined && routeProject !== current.id)) return;
    const t = bookmarkTime;
    if (t == null || !Number.isFinite(Number(t))) return;
    if (draftVersion && !draft && !draftFailed) return;
    player.seek(Number(t));
    // A paused tab can show its exact composite without starting a decoder.
    // Play or a new seek still prepares the stream in the usual way.
    const posterReady = cut && !comparisonPreview && !change && tab?.poster && tab.poster.revision === revision &&
      tab.poster.url === interactiveFrameUrl(cutFrameUrl(current.project, displayedTimeline, Number(t), true, true));
    if (draft || (cut && !posterReady)) player.prepare();
    // The way back from Settings carries the speed the editor was watching at, with their place.
    const speed = Number(params.get("speed"));
    if (speed >= MIN_RATE && speed <= MAX_RATE && Number.isInteger(speed / RATE_STEP)) player.setRate(speed);
    const next = new URLSearchParams(params);
    next.delete("note");
    next.delete("t");
    next.delete("speed");
    next.delete("resumeSource");
    next.delete("sourceTime");
    next.delete("panel");
    next.delete("open");
    next.delete("transcript");
    navigate({ search: next.toString(), hash }, { replace: true });
  }, [covered, routeProject, current.id, params, hash, navigate, bookmarkTime, draftVersion, draft, draftFailed, cut, tab, comparisonPreview, change, current.project, displayedTimeline, revision]);

  useHotkeys((e) => {
    if (!active) return;
    if (cutReview && !inFullScreen() && handleCutArrow(e, stepCut)) return;
    if (matchesShortcut(e, "playPause")) {
      if (playingBefore) return;
      e.preventDefault();
      // Held down, Space is one press: its repeats would flutter between play and pause.
      if (playable && !e.repeat) player.toggle();
    } else if (matchesShortcut(e, "shuttleBack")) {
      if (playingBefore || !playable || isComposing(e)) return;
      e.preventDefault();
      if (!e.repeat) player.shuttleReverse();
    } else if (matchesShortcut(e, "shuttleStop")) {
      if (playingBefore || !playable || isComposing(e)) return;
      e.preventDefault();
      if (!e.repeat) player.shuttleStop();
    } else if (matchesShortcut(e, "shuttleForward")) {
      if (playingBefore || !playable || isComposing(e)) return;
      e.preventDefault();
      if (!e.repeat) player.shuttleForward();
    } else if (matchesShortcut(e, "speedDown")) {
      if (!playable || isComposing(e)) return;
      e.preventDefault();
      stepPlaybackRate(-1, true);
    } else if (matchesShortcut(e, "speedUp")) {
      if (!playable || isComposing(e)) return;
      e.preventDefault();
      if (e.repeat) return;
      // From pause it plays at 1×. A Before clip playing over the monitor only takes the speed.
      if (playingBefore) toggleFastPlaybackRate();
      else playOrSpeedUp();
    } else if (matchesShortcut(e, "markFrame") && simple.onPick) {
      e.preventDefault();
      if (!e.repeat) markFrame();
    } else if (matchesShortcut(e, "aimChat")) {
      e.preventDefault();
      // Held down, N is one press too: it has already picked the moment and asked for the cursor.
      if (e.repeat) return;
      player.pause(true);
      if (playable && duration > 0) selectTime(usePlayerStore.getState().time, "n");
      useUiStore.getState().focusComposer();
    } else {
      const step = matchStepShortcut(e);
      if (step && !isComposing(e)) {
        e.preventDefault();
        if (!playable || duration <= 0) return;
        const target = Math.max(0, Math.min(lastFrame, playbackArrowTime(usePlayerStore.getState().time, step.dir, step.frame, fps)));
        seekFull(target);
        selectTime(target);
      }
    }
  });
  // Playhead shortcuts usable while typing in the chat box (⌘J / ⌘K / ⌘L by default, Ctrl on Windows/Linux).
  useEffect(() => {
    if (!active) return;
    const onChatKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposing(e) || playingBefore || !playable) return;
      // On a Mac Ctrl belongs to the text: ⌃K deletes to the end of the line.
      if (isMacPlatform() && e.ctrlKey && !e.metaKey) return;
      if (!isInEditableElement(e.target) || !e.target.closest(".composer-box")) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      if (matchesShortcut(e, "chatBack")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) player.shuttleReverse();
      } else if (matchesShortcut(e, "chatPause")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) player.toggle();
      } else if (matchesShortcut(e, "chatForward")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) player.shuttleForward();
      }
    };
    window.addEventListener("keydown", onChatKey, true);
    return () => window.removeEventListener("keydown", onChatKey, true);
  }, [active, playable, playingBefore]);
  // A pause the editor makes aims an empty message box at that moment in its tag, without writing into the box.
  const pickOnPause = useRef(() => {});
  pickOnPause.current = () => {
    if (simple.onPick && active && playable && duration > 0) selectTime(usePlayerStore.getState().time, "pause");
  };
  useEffect(() => player.onEditorPause(() => pickOnPause.current()), []);
  const preparing = current.media.find(isPreparingMedia);

  const [controlsIdle, setControlsIdle] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wakeFullscreenControls = useCallback(() => {
    if (!expanded) return;
    setControlsIdle(false);
    if (idleTimer.current !== undefined) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => {
      idleTimer.current = undefined;
      setControlsIdle(true);
    }, FULLSCREEN_IDLE_MS);
  }, [expanded]);
  useEffect(() => {
    if (expanded) wakeFullscreenControls();
    else setControlsIdle(false);
    return () => {
      if (idleTimer.current !== undefined) { clearTimeout(idleTimer.current); idleTimer.current = undefined; }
    };
  }, [expanded, wakeFullscreenControls]);
  useEffect(() => {
    const sync = () => setExpanded(document.fullscreenElement === stage.current);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    document.addEventListener("fullscreenchange", sync);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      window.removeEventListener("keydown", escape);
    };
  }, []);
  // A native full-screen player sits above the whole window, including Settings.
  useLayoutEffect(() => {
    if (!covered) return;
    setExpanded(false);
    if (stage.current && document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {});
  }, [covered]);
  // Leave full screen whenever the keyboard or voice goes to the message box, which full screen hides.
  useEffect(() => useUiStore.subscribe((state, previous) => {
    if (state.composerFocus > previous.composerFocus || (state.voiceHold && !previous.voiceHold)) {
      setExpanded(false);
      if (document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {});
    }
  }), []);
  // Leave the comparison when its decision returns the editor to the thread list.
  const previousChange = useRef(change?.id);
  useEffect(() => {
    if (previousChange.current && !change && expanded) {
      setExpanded(false);
      if (document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {});
    }
    previousChange.current = change?.id;
  }, [change?.id, expanded]);
  async function toggleFullscreen() {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    else if (expanded) setExpanded(false);
    else if (document.fullscreenEnabled && stage.current?.requestFullscreen) {
      try { await stage.current.requestFullscreen(); } catch { setExpanded(true); }
    } else setExpanded(true);
  }
  const view = draftVersion ? "Suggested video" : source ? "Source preview" : hasCut ? "The video" : "Footage";
  const sourceTip = source?.kind === "audio"
    ? "You’re listening to the original recording. Scarlet’s edits aren’t included yet."
    : "You’re watching the original recording. Scarlet’s edits aren’t shown yet.";
  const resolveLeadIn = useCallback(() => {
    const rawTime = openingJoin && reviewCut ? reviewCut.start : usePlayerStore.getState().time;
    const targetTime = Math.max(0, Math.min(rawTime, lastFrame));
    const fastTimeline = pairTimeline ?? laneTimeline;
    const fast = source
      ? scrubFrameUrl(source, null, current.media, targetTime, true)
      : scrubFrameUrl(undefined, fastTimeline, current.media, targetTime, true);
    const activeJoined = reviewCut?.side === "after" ? editedSide?.joined : !reviewCut ? joined : undefined;
    const sharpTimeline = activeJoined?.timeline ?? displayedTimeline ?? laneTimeline;
    const sharpTime = activeJoined ? activeJoined.clock.toMedia(targetTime) : targetTime;
    const sharp = source ? undefined : interactiveFrameUrl(cutFrameUrl(current.project, sharpTimeline, sharpTime, true, true));
    return { fast: interactiveFrameUrl(fast), sharp };
  }, [openingJoin, reviewCut, lastFrame, pairTimeline, laneTimeline, source, current.media, current.project, editedSide?.joined, joined, displayedTimeline]);
  const transitionKey = `${reviewCut?.key ?? selection ?? ""}:${reviewCut?.side ?? ""}`;
  const returnKey = !before && !comparisonPreview && !draftVersion && (source || cut)
    ? JSON.stringify([activeDevice, current.id, branchKey, formatKey, current.renderSettingsRevision, selection]) : undefined;
  const openingTime = tab && bookmarkTime != null && Number.isFinite(Number(bookmarkTime)) && Number(bookmarkTime) >= 0 &&
    (routeProject === undefined || routeProject === current.id) ? Number(bookmarkTime) : undefined;
  const returnedPicture = useReturnPicture(monitor, returnKey, fps, bookmarkTime, tab);
  const [openingPoster] = useState(() => {
    if (!cut || comparisonPreview || returnedPicture || openingTime !== undefined) return;
    const summary = useProjectStore.getState().list.find(p => p.id === current.id);
    if (!summary) return;
    const { poster } = summary;
    if (poster === undefined) return firstVideoPoster(current.media);
    return poster ? interactiveFrameUrl(api.frameUrl(poster.mediaId, poster.time, 480)) : undefined;
  });

  const showMarkTools = !expanded && !!simple.onPick && hasPreview;
  const showVersionSwitcher = !expanded && (simple.versions ?? (!source && !!current.project.head));
  const projectMenu = !expanded && desk?.singleProjectMenu;
  const showProjectInfo = !expanded && !simple.hasTopHeader && !!current.project.name;
  const topDrag = !expanded && !simple.hasTopHeader;
  const mockCanvasAspect = IS_MOCK && !source ? settings.width / settings.height : undefined;

  const eligibleForLiveFile = cut && !paired && !draftVersion && !source && !!fullVideoUrl
    && !playingBefore && !framing && !selectedEdit && !simple.questionPassage && !change;
  const liveFileState = {
    projectId: current.id,
    branchKey,
    formatKey,
    settings,
    settingsRevision: current.renderSettingsRevision,
    fullVideoUrl,
    readyUrl,
    showingHdr,
  };
  const liveFileStateRef = useRef(liveFileState);
  liveFileStateRef.current = liveFileState;

  const unlockLockedFile = useCallback((captureFrame: boolean) => {
    const activeLock = lockedFileRef.current;
    if (!activeLock) return;
    lockedFileRef.current = undefined;
    setLiveFileWaiting(false);
    const sameFile = liveFileStateRef.current.readyUrl === activeLock.url && Math.abs(activeLock.clockShift) <= 1e-3;
    if (sameFile) {
      player.setLiveClock(player.element(), { shift: 0, onSeekResync: undefined });
    } else if (captureFrame && !hasHeldBackUpdate()) {
      holdFrameForResync(activeLock.latestTimeline, usePlayerStore.getState().time, activeLock.warned);
    }
    setLockedFile(undefined);
  }, []);

  // Register live-update support when watching the working cut through a pre-built CachedVideo file.
  useEffect(() => {
    if (!eligibleForLiveFile) {
      if (lockedFileRef.current) unlockLockedFile(false);
      return;
    }
    return registerLivePlayer({
      tryLiveUpdate(shown, next) {
        const el = player.element();
        const curStore = useProjectStore.getState().current;
        const state = liveFileStateRef.current;
        if (!el || !state.fullVideoUrl || el.paused || el.ended || el.readyState < 1) return false;
        const nextProject = curStore?.project;
        if (!nextProject || nextProject.id !== state.projectId) return false;
        const nextFmt = `${nextProject.settings.width}x${nextProject.settings.height}@${nextProject.settings.fps}`;
        if (nextFmt !== state.formatKey || nextProject.settings.sampleRate !== state.settings.sampleRate) return false;
        if (lockedFileRef.current && curStore?.renderSettingsRevision !== lockedFileRef.current.settingsRevision) return false;

        const baseTimeline = lockedFileRef.current?.baseTimeline ?? shown;
        const basePlayhead = el.currentTime;
        const st = usePlayerStore.getState();
        const effectiveRate = st.shuttleRate > 0 ? st.shuttleRate : st.rate;
        const hdrChanged = timelineHdr(curStore?.media ?? [], baseTimeline) !== timelineHdr(curStore?.media ?? [], next);

        const plan = planLiveEditTransition({
          oldTimeline: baseTimeline,
          newTimeline: next,
          settings: nextProject.settings,
          playhead: basePlayhead,
          playbackRate: effectiveRate,
          mode: "file",
          hdrChanged,
          currentClockShift: 0,
        });
        if (plan.kind !== "seamless") return false;

        const nextLock: LockedLiveFile = {
          projectId: state.projectId,
          branch: state.branchKey,
          formatKey: state.formatKey,
          settingsRevision: lockedFileRef.current?.settingsRevision ?? curStore?.renderSettingsRevision,
          url: lockedFileRef.current?.url ?? state.fullVideoUrl,
          hdr: lockedFileRef.current?.hdr ?? state.showingHdr,
          baseTimeline,
          latestTimeline: next,
          clockShift: plan.delta,
          validUntil: plan.validUntil,
          warned: false,
        };
        lockedFileRef.current = nextLock;
        setLiveFileWaiting(false);
        setLockedFile(nextLock);

        const newDuration = timelineDuration(next);
        const newTime = Math.max(0, Math.min(newDuration, basePlayhead + plan.delta));
        player.setLiveClock(el, {
          shift: plan.delta,
          duration: newDuration,
          time: newTime,
          onSeekResync: (_target, commitTime) => {
            if (!lockedFileRef.current) return false;
            commitTime();
            unlockLockedFile(false);
            return true;
          },
        });
        return true;
      },
    });
  }, [eligibleForLiveFile, unlockLockedFile]);

  // Monitor a locked CachedVideo file: resync cleanly on pause, warn as playback nears an upcoming
  // changed boundary, and hand over cleanly right before crossing into diverged footage.
  useEffect(() => {
    if (!activeLockedFile) return;
    if (!usePlayerStore.getState().playing && !usePlayerStore.getState().scrubGesture && lockedFileRef.current) {
      unlockLockedFile(true);
      return;
    }
    const unsubscribe = usePlayerStore.subscribe((now, was) => {
      const lock = lockedFileRef.current;
      if (!lock) return;
      if (!now.playing && !now.scrubGesture && (was.playing || was.scrubGesture)) {
        queueMicrotask(() => {
          if (!usePlayerStore.getState().playing && !usePlayerStore.getState().scrubGesture && lockedFileRef.current) {
            unlockLockedFile(true);
          }
        });
        return;
      }
      if (now.playing && lock.validUntil < Infinity) {
        const speed = Math.max(1, now.shuttleRate > 0 ? now.shuttleRate : now.rate);
        const aheadGuard = LIVE_AHEAD_GUARD_SECONDS * speed;
        if (now.time >= lock.validUntil - 0.1) {
          unlockLockedFile(false);
        } else if (now.time >= lock.validUntil - aheadGuard && !lock.warned) {
          lock.warned = true;
          setLiveFileWaiting(true);
        }
      }
    });
    return () => {
      unsubscribe();
      setLiveFileWaiting(false);
    };
  }, [activeLockedFile, unlockLockedFile]);

  // Clear any live file lock when leaving the project/branch/format.
  useEffect(() => () => {
    lockedFileRef.current = undefined;
    setLiveFileWaiting(false);
  }, [current.id, branchKey, formatKey]);

  const toolsHost = !simple.hasTopHeader && desk?.playerToolsHost;
  const topBar = (showMarkTools || showVersionSwitcher || showProjectInfo || projectMenu) ? (
    <div className="stage-topbar" data-tauri-drag-region={topDrag ? "deep" : undefined}>
      <span className="stage-topbar-start">
        {showMarkTools && <PictureMarkTools projectId={current.id} enabled={canMark} onStart={markFrame} />}
      </span>
      {showProjectInfo && (
        <span className="stage-topbar-center">
          <ProjectInfoPill compact={!!toolsHost} />
        </span>
      )}
      <span className="stage-topbar-end">
        {showVersionSwitcher && <VersionSwitcher onSwitched={simple.onVersionSwitched} />}
        {projectMenu}
      </span>
    </div>
  ) : topDrag && (
    <div className="stage-drag-strip" data-tauri-drag-region="deep" aria-hidden />
  );

  return (
    <section ref={stage} className="cut-preview" aria-label={view} data-expanded={expanded || undefined}
      data-idle={(expanded && controlsIdle) || undefined}
      onPointerMove={expanded ? wakeFullscreenControls : undefined}
      onPointerDown={expanded ? wakeFullscreenControls : undefined}>
      {toolsHost ? createPortal(topBar, toolsHost) : topBar}
      <div className="watch-viewport" style={{ "--picture-aspect": pictureAspect } as CSSProperties}>
        <div ref={monitor} className="watch-monitor" data-landscape={pictureAspect > 1 || undefined}
          onLoadedMetadataCapture={readSourceSize}>
          {layers.map(({ key, layer, before, beforeUrl, beforeWindow, edited, afterWindow, leadIn, showBefore, showAfter }) => {
            const shown = showBefore || showAfter;
            return <div key={layer} className="absolute inset-0"
              inert={!shown} data-parked={!shown || undefined}
              style={{ isolation: "isolate", zIndex: shown ? 0 : -1, ...!shown && { opacity: 0, pointerEvents: "none" } }} aria-hidden={!shown || undefined}>
              {before && (showBefore || allowStandby) && <div key={`before ${key}`} className="absolute inset-0" inert={!showBefore} data-parked={!showBefore || undefined}
                style={{ zIndex: showBefore ? 1 : 0, ...!showBefore && { opacity: 0, pointerEvents: "none" } }} aria-hidden={!showBefore || undefined}>
                <CutSide project={current.project} timeline={before} url={beforeUrl} window={beforeWindow}
                  label={draftVersion ? "Suggested video" : "The video"} fps={settings.fps} active={active} parkedAt={!showBefore ? leadIn : undefined} />
              </div>}
              {edited && (showAfter || allowStandby) && !(monitorFile && edited.url === monitorFile && edited.joined.version === shownCut.head) && <div key="after" className="absolute inset-0" inert={!showAfter} data-parked={!showAfter || undefined}
                style={{ zIndex: showAfter ? 1 : 0, ...!showAfter && { opacity: 0, pointerEvents: "none" } }} aria-hidden={!showAfter || undefined}>
                <CutSide key={edited.joined.version} project={current.project} timeline={edited.joined.timeline} url={edited.url} window={afterWindow}
                  joins={edited.joined.clock} label={edited.url ? "The video" : "Suggested video"} fps={settings.fps} active={active}
                  parkedAt={!showAfter ? edited.joined.clock.toMedia(leadIn) : undefined} />
              </div>}
            </div>;
          })}
          {monitorFile && <div className="absolute inset-0" data-parked={parked || undefined}
            inert={parked} aria-hidden={parked || undefined}
            style={parked ? { opacity: 0, pointerEvents: "none" } : undefined}>
            <CachedVideo key={`${monitorFile}:${formatKey}`} url={monitorFile} frameAspect={mockCanvasAspect}
              label={source?.name ?? (draftVersion && !workingAfter ? "Suggested video" : "The video")}
              preview={!source && !showingHdr} hidden={false} active={active} autoPlay={!!source && autoPlaySource} fps={settings.fps}
              joins={workingAfter?.joined.clock ?? joined?.clock} parkedAt={parkedAt} onHdrFallback={showingHdr ? hdr?.fail : undefined} />
          </div>}
          {!paired && !monitorFile && (openingJoin || (draftVersion && !draft && !fullVideoUrl && !joined) ? <div className="absolute inset-0 grid place-content-center gap-2 p-4 text-center text-sm text-muted" role="status">
            {draftFailed ? <>Couldn’t open this version.<button className="btn-ghost" onClick={onRetryDraft}>Retry</button></>
              : !openingJoin && "Opening the suggestion…"}
          </div> : joined ? <div className="absolute inset-0">
            <CutStream key={`${joined.version}:${formatKey}`} project={current.project} timeline={joined.timeline} version={joined.version} joins={joined.clock} proposed onStart={noop} />
          </div> : draftVersion && draft ? <div className="absolute inset-0">
            <CutStream key={`${draftVersion}:${formatKey}`} project={current.project} timeline={draft} version={draftVersion} proposed onStart={noop} />
          </div> : !source && !cut && !change && (pendingImports > 0 || preparing) ? <ImportPreview projectId={current.id} preparing={preparing} onMedia={onMedia} />
            : <Player key={source ? `source-${source.id}` : `${current.id}:${formatKey}`} source={source} autoPlaySource={autoPlaySource} cut={cut} hidden={false} tab={tab} openingTime={openingTime}
            active={active} rejectedOriginal={rejectedOriginal} onRejectOriginal={rejectOriginal} onMedia={onMedia} />)}
          {!showingHdr && atSelectedFrame && selectedTime !== undefined && selectedFrameUrl &&
            <SelectedCutFrame key={JSON.stringify([fullVideoUrl, selectedFrameUrl])} time={selectedTime} url={selectedFrameUrl} fps={fps} />}
          <MonitorLoadOverlay
            monitor={monitor}
            openingJoin={!!openingJoin}
            openingDraft={!!draftVersion && !draft && !fullVideoUrl && !joined}
            audioOnly={source?.kind === "audio"}
            initialPicture={returnedPicture ?? openingPoster}
            applyingEdits={!source && applyingEdits}
            disabled={!!cutLoadError || !!draftFailed || (!!playingBefore && (!original.timeline || !original.range)) || (!!framing && !playing) || !hasPreview}
            transitionKey={transitionKey}
            resolveLeadIn={resolveLeadIn}
            canWatchBefore={reviewCut?.side === "after" && !openingJoin}
          />
          {simple.label && <div className="simple-on-video" role="status">{simple.label}</div>}
          {!expanded && !playingBefore && !framing && <PictureMarks projectId={current.id} version={source ? undefined : monitorTimeline?.version ?? rangeVersion} mediaId={source?.id} fps={fps} />}
          {/* The edits saved while the video played come in as it stops, with a word that they did. */}
          {!source && <CaughtUpOnMonitor />}
          {/* ⌘Z says on the picture that it is taking a step back, and then that it has. */}
          {!source && <UndoNotice projectId={current.id} />}
          {simple.notice}
          {cutLoadError && <div className="cut-load-error absolute inset-x-0 top-0 z-10 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 bg-black/75 p-2 text-center text-sm">
            {/* Why, on hover, only when it reads as a sentence: a command, a path or a code says nothing to the editor. */}
            <span role="alert" className="min-w-0 [overflow-wrap:anywhere]" title={cutLoadError.reason && failureReason(cutLoadError.reason)}>{cutLoadError.message}</span>
            {cutLoadError.retry && <button type="button" className="btn-quiet shrink-0" onClick={cutLoadError.retry}>Retry</button>}
          </div>}
          {playingBefore && originalChange && selectedPassage ? <EditBeforePreview key={threadView?.request}
            change={originalChange} original={original} passage={selectedPassage} active={active}
            clock={<PlayerTime end={duration} coarse />} playbackRef={beforeClip} />
            : framing && displayedTimeline ? <FramingPreview
            key={JSON.stringify([selection, threadView?.threadId, threadView?.selected?.changeId, threadView?.request])}
            project={current.project} timeline={displayedTimeline} original={original} duration={duration} before={before} coarse onAfter={after} />
            : hasPreview && <MonitorPlayback playing={playing} playable={playable}
            sourceLabel={source && <span className="monitor-source" role="note" tabIndex={0} title={sourceTip} aria-description={sourceTip}>
              {source.kind === "audio" ? "Original audio" : "Original footage"}
            </span>}
            onToggle={() => player.toggle()}>
            <PlayerTime end={duration} displayClock={simple.displayClock} coarse />
          </MonitorPlayback>}
          {reviewing && wideMonitor && <div className="player-review-host" ref={setReviewHost} />}
          {hasPreview && <div className="monitor-controls">
            <MuteButton />
            <PlaybackSpeed playable={playable} />
            {expanded && returnToGrid && <button type="button" className="btn-icon" aria-label="Back to grid" title="Back to grid"
              onClick={e => { blurOnPointerClick(e); void toggleFullscreen().then(returnToGrid); }}>
              <Icon name="library" size={15} />
            </button>}
            <button className="btn-icon" onClick={e => { blurOnPointerClick(e); void toggleFullscreen(); }} aria-label={expanded ? "Exit full screen" : "Full screen"} title={expanded ? "Exit full screen" : "Full screen"}>
              <FullscreenIcon expanded={expanded} />
            </button>
          </div>}
        </div>
        {/* Keep the overview's preview decoder outside the monitor and independent of the zoomed timeline. */}
        {hasPreview &&
          <ReviewBar key={timelineSubject} version={workingOverview ? shownCut.timeline?.version : source?.id ?? draftVersion}
            marks={expanded || source ? undefined : unseenMarks} locating={simple.locatingReviewMarks}
            duration={overviewDuration} timeAt={simple.displayClock?.toDisplay}
            frameAt={workingOverview ? overviewFrame : frameAt} hoverVideo={simple.displayClock ? undefined : hoverVideo}
            assetColor={assetColor} fps={fps} onSeek={t => seekFull(overviewTime(t))} onSelectTime={t => selectTime(overviewTime(t))}
            onScrubStart={scrubStart} />}
      </div>
      {hasPreview && <div className="cut-transport">
        {selectedEdit && simple.compareHost && !selectedEdit.marker && createPortal(editCompare, simple.compareHost)}
        {selectedEdit && simple.compareHost === undefined && <div className="thread-review-tools">
          <p className="timeline-edit-description" role="status">{selectedEdit.label}</p>
          {!selectedEdit.marker && editCompare}
        </div>}
        <ReviewTransportContext.Provider value={reviewHost}>{simple.above}</ReviewTransportContext.Provider>
        <div>
          <PlayerTimeline tab={tab} tabKey={returnKey} expandedCut={expandedCut} activeShortcuts={active && !expanded} subjectKey={timelineSubject}
            foot={simple.foot} duration={duration} pictureAspect={pictureAspect} previewStrip={laneStrip} hoverVideo={hoverVideo}
            waveform={{ media: current.media, mediaPaused: current.project.mediaPaused, source, timeline: laneTimeline, ...sameClockBefore && {
              audioFrom: playingBefore ? sameClockBefore : undefined, scaleWith: playingBefore ? laneTimeline : sameClockBefore } }} frameAt={frameAt} onSeek={seekFull} onSelectTime={selectTime} onScrubStart={scrubStart}
            onAddTime={simple.onPick ? time => { seekFull(time); selectTime(time, "add"); } : undefined}
            range={simple.onRange ? shownRange : undefined} onRange={simple.onRange ? markRange : undefined} fps={fps}
            typedTimes={simple.typedTimes} activity={simple.activity} marks={simple.marks} fit={simple.fit} gaps={simple.gaps} skippedRanges={simple.skippedRanges} onGap={simple.onGap} onBand={simple.onBand} cutAdjust={simple.cutAdjust} displayClock={simple.displayClock}
            highlight={simple.focus ?? (selectedEdit
              ? editFocus(selectedEdit, duration) ?? (duration > 0 ? { key: `whole:${selectedKey}`, view: { start: 0, end: duration } } : undefined)
              : undefined)} />
        </div>
      </div>}
    </section>
  );
}
