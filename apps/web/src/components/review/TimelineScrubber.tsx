import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createStore, useStore } from "zustand";
import type { TimeRange } from "@scarlet/timeline";
import type { ProjectTabState } from "../../stores/projectTabCache";
import { useUiStore, type MarkedRange } from "../../stores/ui";
import { useRangePicker } from "../../stores/rangePicker";
import { Icon } from "../ui/primitives";
import { ariaKeyShortcut, formatBinding, holdsModifier, matchesZoomShortcut, modifierLabel, timelineZoomWheelHint, useShortcutsStore } from "../../stores/shortcuts";
import { blurOnPointerClick, ignorePageShortcut, isModifiedWorkspaceShortcut, useHotkeys } from "../../lib/hotkeys";
import { playbackLog } from "../../lib/playbackLog";
import type { ExpandedCut } from "../../lib/expandedCut";
import type { ScrubRelease } from "../../lib/player";
import type { WaveformMedia } from "./TimelineWaveform";
import { ScrubPreview, type HoverVideo } from "../player/ScrubPreview";
import { TimelineActivity, type TimelineCue } from "./TimelineActivity";
import { usePlayerStore } from "../../stores/player";
import { TimelineRuler } from "./TimelineRuler";
import { savedTimelineView, useTimelineZoom, type Playhead } from "./useTimelineZoom";
import { FloatingScrubLoupe, type ScrubLens } from "./FloatingScrubLoupe";
import { hasZoomableAudio, waveformLensLayout, WaveformZoomLens } from "./WaveformZoomLens";
import { lengthLabel } from "../../lib/format";
import type { TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { LOUPE_PX_PER_FRAME, lastFrameBefore, rangeEdges, useRangeSelect } from "./TimelineRange";
import { useCutTrim, type CutAdjustOptions, type NudgedEdge } from "./TimelineCutTrim";
import type { ProgressFocus } from "../player/SimpleProgress";
import type { ShownStrip } from "./shownStills";
import { HeldStillsContext, MediaLanes, stripUrl, type FrameAt, type HeldStills, type PreviewStrip } from "./TimelineFilmstrip";
import { bandLabel, dotState, gapAt, gapLabel, isPill, LANDING_PLAYS, layoutMarks, MARK_GAP, nearestMark, ZOOM_STEPS, type MarkLayout, type TimelineDot, type TimelineGap } from "./timelineMarkerLayout";
import { grabsPlayhead, TimelineClock, TimelineSlider } from "./TimelineSlider";

export { gapAt };
export type { CutAdjustOptions, TimelineDot, TimelineGap };

/** Hovering a chat row lights its marker without re-rendering the workspace. */
export const EditHoverContext = createContext(createStore<number | undefined>(() => undefined));

/** Moving between edits only changes the cursor and the old and new highlights. The scrubber
 * itself needs to draw again only when a waiting edit's note or pinned preview time changes. */
function useHighlights(cursor: RefObject<HTMLElement | null>, marks?: MarkLayout[]) {
  const cursorClass = marks ? "is-aimed" : "is-gap-aimed";
  const aimed = useRef(false);
  const row = useContext(EditHoverContext);
  const [hover] = useState(() => createStore<string | undefined>(() => undefined));
  const [nodes] = useState(() => new Map<string, HTMLElement>());
  const previous = useRef<HTMLElement[]>([]);
  function paint() {
    cursor.current?.classList.toggle(cursorClass, aimed.current);
    const lit: HTMLElement[] = [];
    const light = (key?: string) => {
      const node = key && nodes.get(key);
      if (node) lit.push(node);
    };
    light(hover.getState());
    const time = row.getState();
    if (marks && time !== undefined) {
      for (const mark of marks) if (mark.times.includes(time)) light(mark.key);
    }
    for (const node of previous.current) if (!lit.includes(node)) node.classList.remove("is-hot");
    for (const node of lit) if (!node.classList.contains("is-hot")) node.classList.add("is-hot");
    previous.current = lit;
  }
  useLayoutEffect(() => {
    // Removing the layer under a stationary pointer doesn't fire pointerleave.
    if (!cursor.current) {
      aimed.current = false;
      hover.setState(undefined);
    }
    // A redraw can replace a node or its class while the pointer stays still.
    paint();
    return marks && row.subscribe(paint);
  });
  const ref = useCallback((key: string) => (node: HTMLElement | null) => {
    if (node) nodes.set(key, node);
    else nodes.delete(key);
  }, [nodes]);
  function point(key?: string, clickable = !!key) {
    if (aimed.current === clickable && hover.getState() === key) return;
    aimed.current = clickable;
    hover.setState(key);
    paint();
  }
  return { hover, ref, point, aimed };
}

interface TimelineScrubberProps {
  tab?: Pick<ProjectTabState, "filmstrip">;
  tabKey?: string;
  activeShortcuts?: boolean;
  /** Sits in the timeline's bottom row, between the clock and the zoom: what ⌘Z takes back. */
  foot?: ReactNode;
  duration: number;
  start?: number;
  playhead?: Playhead;
  waveform?: WaveformMedia;
  pictureAspect?: number;
  previewStrip?: PreviewStrip | null;
  hoverVideo?: HoverVideo;
  frameAt: FrameAt;
  onSeek(time: number): void;
  /** Commit an editor-selected position, independently of playback updates. */
  onSelectTime?(time: number): void;
  /** Suspend playback during a pointer drag. The returned callback runs on release. */
  onScrubStart?(gesture: AbortSignal): ((release?: ScrubRelease) => void) | undefined;
  /** The simple view's highlight: zoom to the change and shade what it touches. */
  highlight?: ProgressFocus;
  /**
   * The simple view's change dots: the edits of the request picked in the chat, or of the one that's open. They are all
   * that view's timeline marks. Hovering one shows only the frame and its time, and names one waiting on the editor.
   */
  marks?: TimelineDot[];
  activity?: readonly TimelineCue[];
  /** Times mentioned in the unsent message, on this timeline. */
  typedTimes?: number[];
  /** Footage other cuts took out, marked over the version the timeline shows. */
  gaps?: TimelineGap[];
  /** Passages the current playback skips, in this timeline's clock. */
  skippedRanges?: TimeRange[];
  /** A click inside a skipped gap, at the time it points to. It doesn't seek: the caller decides where to play it. */
  onGap?(gap: TimelineGap, time: number): void;
  /** A click inside the highlight's band, at the time it points to. It doesn't seek: the caller decides where to play it. */
  onBand?(time: number): void;
  /** Hover-only edge drag handles on an open cut's band (applied cut or waiting call). Invisible at rest. */
  cutAdjust?: CutAdjustOptions;
  /** Changes each time the caller asks for the whole timeline, which it then zooms out to. */
  fit?: number;
  /** The stretch the editor marked for the message they're writing, in this timeline's clock. */
  range?: MarkedRange;
  /**
   * A drag along the ruler marks a stretch, and its handles adjust it. With this, a press on the ruler that doesn't move
   * still moves the playhead; without it the ruler scrubs like the rest of the timeline.
   */
  onRange?(range: MarkedRange | undefined, byKey?: boolean): void;
  /** Modified click anywhere on the timeline: that moment's time goes into the message being written. */
  onAddTime?(time: number): void;
  /** Identifies which timeline subject (such as project + version) this scrubber shows, so zoom and held stills never carry across versions. */
  subjectKey?: string;
  /** The video's frame rate: a marked range's ends sit on frames. */
  fps?: number;
  /** Maps displayed-timeline positions to the working video's clock when showing an earlier version with cuts expanded. */
  displayClock?: TimelineDisplayClock;
}

const noRange = () => {};

export function PlayerTimeline({ expandedCut: cut, ...props }: Omit<TimelineScrubberProps, "playhead"> & { expandedCut?: ExpandedCut }) {
  if (!cut) return <TimelineScrubber {...props} />;
  // Only the lanes include the inserted passage. Convert every seek and selection back to player time.
  // Cached sheets and the hover video are single-version sources, so sample the two versions via frameAt.
  const { toView, toMedia, expandRange, expandGap } = cut;
  const { onAddTime, onRange } = props;
  return <TimelineScrubber {...props} duration={cut.duration} playhead={toView} displayClock={cut.displayClock}
    waveform={props.waveform && { ...props.waveform, timeline: cut.waveform }} previewStrip={undefined} hoverVideo={undefined}
    skippedRanges={[cut.band, ...(props.skippedRanges?.map(expandRange) ?? [])]} gaps={props.gaps?.flatMap(expandGap)}
    typedTimes={props.typedTimes?.map(toView)} range={props.range && expandRange(props.range)}
    onSeek={time => props.onSeek(toMedia(time))} onSelectTime={time => props.onSelectTime?.(toMedia(time))}
    onAddTime={onAddTime && (time => onAddTime(toMedia(time)))}
    onRange={onRange && ((range, byKey) => {
      if (!range) return onRange(undefined, byKey);
      const start = toMedia(range.start), end = toMedia(range.end);
      onRange(end > start ? { ...range, start, end } : undefined, byKey);
    })} />;
}

/**
 * What a timeline showed, for the one built in its place. A new working cut builds the timeline again: of the same
 * footage (`subject`) and with the same change open (`highlight`), it keeps the stretch the editor had zoomed to.
 * `view` is that stretch; none when it showed the whole video, which the next one then does too.
 */
/** `banded`: the highlight's band was in that view, so the editor hadn't looked away from it. */
interface KeptView { subject: string; highlight: string; view?: { from: number; span: number }; banded: boolean }

/**
 * Whether a stretch of the timeline (all of it when there is no `view`) shows `band`: all of it, or, zoomed in on a
 * long one, only footage inside it. A band of no length (a join) is shown when its moment is.
 */
function showsBand(view: { from: number; span: number } | undefined, band: TimeRange) {
  if (!view) return true;
  const to = view.from + view.span, eps = 1e-6;
  return (band.start >= view.from - eps && band.end <= to + eps) || (band.start <= view.from + eps && band.end >= to - eps);
}

export function TimelineScrubber(props: TimelineScrubberProps) {
  const { start, duration, waveform, subjectKey: explicitSubject, tab, tabKey } = props;
  const subject = [explicitSubject, waveform?.source?.id, waveform?.original, start];
  const context = [...subject, waveform?.timeline?.version, duration];
  const key = JSON.stringify(context);
  const kept = useRef<KeptView>(undefined);
  // The edge of the open edit that ← → last moved. Its move is a new working cut, which builds the timeline again:
  // the one built in its place gives that edge the keys back.
  const nudged = useRef<NudgedEdge>(undefined);
  const held = useRef<HeldStills>(undefined);
  const subjectKey = JSON.stringify(subject);
  // A saved version replaces the slider, but keyboard focus belongs to this project and mix.
  const focusedControl = useMemo(() => ({ current: -1 }), [subjectKey]);
  // A live save can change duration while the pointer owns the native thumb. Keep this
  // instance through release, still passing it the latest timeline and playhead.
  const [zoomDrag, setZoomDrag] = useState<{ key: string; subject: string; pointer: number; input: HTMLInputElement }>();
  const holdingZoom = zoomDrag?.subject === subjectKey;
  useLayoutEffect(() => {
    if (!zoomDrag) return;
    if (!holdingZoom) { setZoomDrag(undefined); return; }
    const end = (event: Event) => {
      if (event instanceof PointerEvent && event.pointerId !== zoomDrag.pointer) return;
      zoomDrag.input.blur();
      setZoomDrag(undefined);
    };
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("blur", end);
    };
  }, [zoomDrag, holdingZoom]);
  // Restore only on a fresh mount. Live edits keep the previous cut underneath
  // the new one as before, but a tab cannot borrow another version's pictures.
  const filmstripKey = tab && tabKey ? JSON.stringify([tabKey, key]) : undefined;
  const strips = useMemo<RefObject<ShownStrip[]>>(() => ({
    current: filmstripKey && tab?.filmstrip?.key === filmstripKey ? tab.filmstrip.strips : [],
  }), [subjectKey, tab]); // eslint-disable-line react-hooks/exhaustive-deps
  const carry = useMemo(() => ({ subject: subjectKey, built: key, start: start ?? 0, duration, held, strips, tab, filmstripKey }),
    [subjectKey, key, start, duration, strips, tab, filmstripKey]);
  // Building the timeline again reloads every still on it, so say what made it.
  const built = useRef<unknown[]>(undefined);
  useEffect(() => {
    const before = built.current;
    built.current = context;
    if (!before || JSON.stringify(before) === key) return;
    const names = ["subject", "source", "original", "start", "version", "duration"];
    const changed = Object.fromEntries(names.flatMap((name, i) =>
      JSON.stringify(before[i]) === JSON.stringify(context[i]) ? [] : [[name, `${String(before[i])}->${String(context[i])}`]]));
    playbackLog("timeline rebuilt", changed);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return <HeldStillsContext.Provider value={carry}>
    <Scrubber key={holdingZoom ? zoomDrag.key : key} {...props} subject={subjectKey} focusedControl={focusedControl}
      kept={kept} nudged={nudged} activity={holdingZoom ? undefined : props.activity} onZoomPress={e => {
        if (e.button === 0 && !zoomDrag) setZoomDrag({ key, subject: subjectKey, pointer: e.pointerId, input: e.currentTarget });
      }} />
  </HeldStillsContext.Provider>;
}

function Scrubber({ duration, start = 0, playhead, waveform, activeShortcuts, subject, subjectKey, focusedControl, onZoomPress, kept, nudged, foot,
  pictureAspect = 16 / 9, frameAt, previewStrip, hoverVideo, onSeek, onSelectTime, onScrubStart, highlight, marks, activity, typedTimes, gaps, skippedRanges, onGap, onBand, cutAdjust, fit, range, onRange, onAddTime, fps = 30, displayClock }:
  TimelineScrubberProps & { subject: string; focusedControl: RefObject<number>; onZoomPress: (e: PointerEvent<HTMLInputElement>) => void;
    kept: RefObject<KeptView | undefined>; nudged: RefObject<NudgedEdge | undefined> }) {
  const scrubbing = usePlayerStore(s => !!s.scrubGesture);
  // The message box's icon is open: the passage the message is about lights up.
  const aimLit = useUiStore(s => s.aimLit);
  const total = Number.isFinite(duration) ? Math.max(0, duration) : 0;
  const picking = useRangePicker(s => s.active) && !!onRange && total > 0;
  const end = start + total;
  const slider = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Remember only a control that still had the keys as it left. Never pull them back from another field.
    const controls = [slider.current!, ...panel.current!.querySelectorAll<HTMLElement>(".timeline-zoom-row > button, .timeline-zoom-slider")];
    if (document.activeElement === document.body) controls[focusedControl.current]?.focus({ preventScroll: true });
    focusedControl.current = -1;
    return () => { focusedControl.current = controls.findIndex(control => control === document.activeElement); };
  }, [focusedControl]);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = slider.current!;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // The zoom lives in the row under the timeline, so the ruler runs the full width.
  const zoomSpace = 0;
  const track = useRef<HTMLDivElement>(null);
  const [lens, setLens] = useState<ScrubLens>();
  const drag = useRef<{
    id: number; start: number; span: number; lifetime: AbortController; finish?: () => void;
    time?: number; x: number; x0: number; y0: number; paint?: number;
    fine?: { x: number; frame: number; anchorAt: number };
    /** A dotted cut pressed on Before: a click opens it, a drag promotes to a normal scrub. */
    gap?: TimelineGap;
  } | null>(null);
  const lastFrame = lastFrameBefore(end, fps);
  const firstFrame = Math.min(lastFrame, Math.max(0, Math.ceil(start * fps - 1e-6)));
  useLayoutEffect(() => () => {
    // A new working cut builds the timeline again. A drag held just then ends with the timeline it was on: the video
    // it paused carries on as it was, instead of staying paused under a pointer that no longer moves anything.
    const gesture = drag.current;
    if (!gesture) return;
    drag.current = null;
    if (gesture.paint !== undefined) cancelAnimationFrame(gesture.paint);
    gesture.lifetime.abort();
    gesture.finish?.();
  }, []);
  // Zoom to a highlighted change when it appears, and leave the zoom where the editor is when it closes (so Reject,
  // Esc, or finishing a review never snaps the timeline all the way back out). The zoom stays free in between.
  const highlightView = highlight && highlight.view.end > highlight.view.start ? highlight.view : undefined;
  const highlightKey = highlightView ? (highlight?.key ?? `${highlightView.start}/${highlightView.end}`) : "";
  // What has to be in view for the change to be seen: its band, or the stretch it zooms to when it has none.
  const highlightBand = highlightView ? highlight?.band ?? highlightView : undefined;
  // The timeline this one takes the place of, when all that changed is the working cut under it. Its zoom is kept
  // when closing/rejecting an edit, on a keepView highlight, or while an open edit's band stays in view (#686).
  const keepHighlightView = !!highlight?.keepView;
  const [carried] = useState(() => {
    const was = kept.current;
    if (was?.subject !== subject) return undefined;
    if (keepHighlightView || !highlightKey) return was;
    if (was.highlight !== highlightKey) return undefined;
    if (!highlightBand || !was.banded || !was.view) return was;
    const span = Math.min(was.view.span, total);
    const view = { from: Math.max(start, Math.min(was.view.from, end - span)), span };
    return showsBand(view, highlightBand) ? was : undefined;
  });
  // Only the main timeline and raw files have a durable identity. A review's automatic close-up is temporary.
  const remember = !highlightKey || keepHighlightView ? subjectKey : undefined;
  const [initialView] = useState(() => carried ? carried.view : remember ? savedTimelineView(remember) : undefined);
  const { view: { from, span }, samples, target, minSpan, zoomBy, fitRange, stopZoom, reveal } =
    useTimelineZoom(track, start, total, playhead, drag, initialView, remember);
  const shownFrom = target?.from ?? from, shownSpan = target?.span ?? span;
  const shownView = shownSpan < total ? { from: shownFrom, span: shownSpan } : undefined;
  // A timeline that doesn't know the video's length yet has shown nothing to keep, and couldn't zoom to its change.
  useLayoutEffect(() => {
    if (total > 0) kept.current = { subject, highlight: highlightKey, view: shownView, banded: !highlightBand || showsBand(shownView, highlightBand) };
  }, [kept, subject, highlightKey, shownFrom, shownSpan, total, highlightBand?.start, highlightBand?.end]); // eslint-disable-line react-hooks/exhaustive-deps
  // A carried view was already zoomed to its change, or left it since: it isn't zoomed to it a second time.
  const fittedHighlight = useRef<{ key: string; keepView: boolean } | undefined>(
    carried ? { key: highlightKey, keepView: keepHighlightView } : undefined,
  );
  useLayoutEffect(() => {
    const previous = fittedHighlight.current;
    fittedHighlight.current = { key: highlightKey, keepView: keepHighlightView };
    if (previous?.key === highlightKey || (previous === undefined && !highlightKey)) return;
    if (keepHighlightView || !highlightView) return;
    fitRange(highlightView.start, highlightView.end, previous !== undefined);
  }, [highlightKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // The same change placed again on this timeline keeps its key, so the zoom stays as the editor left it. When it moves
  // out of a view that showed it, it is zoomed to again: the band on the card is never left off the timeline.
  const placedBand = useRef({ key: highlightKey, band: highlightBand });
  useLayoutEffect(() => {
    const was = placedBand.current;
    placedBand.current = { key: highlightKey, band: highlightBand };
    if (keepHighlightView || !highlightView || !highlightBand || !was.band || was.key !== highlightKey) return;
    if (was.band.start === highlightBand.start && was.band.end === highlightBand.end) return;
    if (showsBand(shownView, was.band) && !showsBand(shownView, highlightBand)) fitRange(highlightView.start, highlightView.end);
  }, [highlightKey, highlightBand?.start, highlightBand?.end, keepHighlightView]); // eslint-disable-line react-hooks/exhaustive-deps
  // The caller asked for the whole timeline. A timeline built since hasn't been asked.
  const fitAsked = useRef(fit);
  useLayoutEffect(() => {
    if (fitAsked.current === fit) return;
    fitAsked.current = fit;
    fitRange();
  }, [fit]); // eslint-disable-line react-hooks/exhaustive-deps
  const to = from + span;
  const percent = (t: number) => span ? (t - from) / span * 100 : 0;
  /** The time a press on the slider points to, kept inside `within`. */
  const pressedTimeIn = (clientX: number, within: TimeRange) => {
    const rect = slider.current!.getBoundingClientRect();
    const at = rect.width > 0 ? from + span * (clientX - rect.left) / rect.width : within.start;
    return Math.max(within.start, Math.min(within.end, at));
  };
  const bandText = highlight?.band && highlight.bandLabel
    ? bandLabel(highlight.bandLabel, (Math.min(100, percent(highlight.band.end)) - Math.max(0, percent(highlight.band.start))) * width / 100) : undefined;
  // A zoom on its way works out its runs for where it is going, so its pills don't change on the way there.
  const markLayout = useMemo(() => marks ? layoutMarks(marks, from, span, width, shownSpan) : [], [marks, from, span, width, shownSpan]);
  const markLayer = useRef<HTMLDivElement>(null);
  const { hover: markHover, ref: markRef, point: setHotMark, aimed } = useHighlights(markLayer, markLayout);
  // An edit's arrival plays once. Markers are drawn again as the cut's timeline settles, a pill takes in a newer edit
  // or the view moves, and each would start the moment over, so a marker drawn again picks it up where it is, and one
  // drawn after it ended is simply there. The offset is fixed the first time a marker is drawn for a landing, since
  // changing it on a running animation would skip it ahead.
  const landingOffsets = useRef(new Map<string, { offset: number; landedAt: number }>());
  // A pass can mark hundreds of cuts. Rebuild their nodes only when the markers change.
  const markNodes = useMemo(() => {
    const now = Date.now();
    const offsets = landingOffsets.current;
    for (const [id, { landedAt }] of offsets) if (now - landedAt > 10 * LANDING_PLAYS) offsets.delete(id);
    const elapsed = (id: string, landedAt: number) => {
      if (!offsets.has(id)) offsets.set(id, { offset: Math.max(0, now - landedAt), landedAt });
      return offsets.get(id)!.offset;
    };
    const fresh = (dot: TimelineDot) => !!dot.landed && now - (dot.landedAt ?? now) < LANDING_PLAYS;
    const closing = (id: string, left: number, delay: number) =>
      <i key={id} aria-hidden="true" className="simple-timeline-closing" style={{ left: `${left}%`, animationDelay: `${-delay}ms` }} />;
    return <>{markLayout.map(mark => {
      const { key, dots, at } = mark;
      const on = dots.some(dot => dot.current);
      // Only a marker that is new arrives: one made of edits that all just landed. A pill that was already there takes
      // a newer edit in quietly, and only that cut's red closes up, where it is.
      const arrived = dots.filter(fresh);
      const isNew = arrived.length > 0 && arrived.length === dots.length;
      const landed = !isNew ? undefined : arrived.some(dot => dot.landed === "cut") ? "cut" : "edit";
      const landedAt = Math.max(...arrived.map(dot => dot.landedAt ?? now));
      const delay = isNew ? elapsed(`${key}|${landedAt}`, landedAt) : 0;
      const node = <i key={key} ref={markRef(key)} aria-hidden="true" data-state={dotState(dots)} data-landed={landed} data-leaving={dots.length === 1 && dots[0]!.leaving ? "" : undefined}
        className={`simple-timeline-mark is-tick${isPill(mark) ? " is-cluster" : ""}${on ? " is-on" : ""}`}
        style={{ left: `${at}%`, ...landed && delay > 0 && { animationDelay: `${(landed === "cut" ? 260 : 0) - delay}ms` } }} />;
      // A cut just applied: a sliver of its red closes up where the footage came out, then its marker arrives.
      if (landed === "cut") return [closing(`${key}-closing`, at, delay), node];
      const cuts = arrived.filter(dot => dot.landed === "cut" && dot.time >= from && dot.time <= from + span);
      return cuts.length ? [...cuts.map(dot => {
        const id = `${key}-closing-${dot.edit ?? dot.time}`;
        return closing(id, percent(dot.time), elapsed(`${id}|${dot.landedAt}`, dot.landedAt ?? now));
      }), node] : node;
    })}</>;
  }, [markLayout, markRef]); // eslint-disable-line react-hooks/exhaustive-deps
  // Hovering a marker shows the frame and its time, as anywhere on the timeline. One holding what waits on the editor
  // shows its title, and the frame is that one's.
  const waiting = useStore(markHover, key => key === undefined ? undefined
    : markLayout.find(mark => mark.key === key)?.dots.find(dot => dot.state === "check" && dot.need));
  const markNote = waiting && <span className="simple-timeline-need"><span className="simple-timeline-need-text">{waiting.need}</span></span>;
  const markTimeRange = useShortcutsStore(s => s.bindings.markTimeRange);
  const [markHeld, setMarkHeld] = useState(false);
  useEffect(() => {
    setMarkHeld(false);
    if (!onAddTime) return;
    const key = (e: KeyboardEvent) => setMarkHeld(holdsModifier(e, markTimeRange));
    const off = () => setMarkHeld(false);
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    window.addEventListener("blur", off);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("keyup", key); window.removeEventListener("blur", off); };
  }, [!!onAddTime, markTimeRange]); // eslint-disable-line react-hooks/exhaustive-deps
  // With the modifier held, the card shows the pointer's own time over a marker too: the one a press adds.
  const addNote = markHeld && onAddTime && <span className="simple-timeline-add">Click to add this time · drag for a range</span>;
  // Held, the modifier marks over a cut or an edit too, as the note says: the press is left for the timeline.
  const marksAnywhere = (e: PointerEvent<HTMLElement>) => !!onAddTime && !!onRange && holdsModifier(e, markTimeRange);
  // A click on another cut's footage opens its edit, whichever side plays (the editor asked for it on 2026-11-30: a press
  // on a cut should pick it). Skipped footage no edit is known for can be heard: a press hands it to the caller.
  const { ref: gapRef, point: setHotGap } = useHighlights(slider);
  const pressedGap = useRef<TimelineGap | undefined>(undefined);
  const interactiveGaps = useMemo(() => gaps?.filter(g => !!g.open || !!onGap) ?? [], [gaps, onGap]);
  const gapNodes = useMemo(() => <>{gaps?.map(gap => {
    const left = Math.max(0, percent(gap.start)), right = Math.min(100, percent(gap.end));
    if (right <= 0 || left >= 100) return null;
    const skipped = gap.skipped && !!onGap;
    // A waiting call's gap opens the call as soon as it's pressed: the caller does that.
    const hears = skipped && (!gap.open || !!gap.call);
    const clickable = !hears && !!(gap.open || onGap);
    const key = `${gap.start}/${gap.end}`;
    // Pointer only, like the band: the keyboard reaches Before with \.
    const label = gapLabel(gap, (right - left) * width / 100);
    return <span key={key} ref={gapRef(key)} aria-hidden="true"
      className={`simple-timeline-gap${gap.call ? " is-call" : ""}${skipped ? " is-skipped" : ""}${clickable && !skipped ? " is-clickable" : ""}`}
      style={{ left: `${left}%`, width: `${right - left}%` }}
      onPointerDown={hears ? e => {
        if (e.button !== 0 || !e.isPrimary || drag.current || marksAnywhere(e)) return;
        // This side would land past the gap, so a click goes to the caller instead of starting a scrub.
        e.stopPropagation();
        onGap!(gap, pressedTimeIn(e.clientX, gap));
      } : clickable ? e => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return;
        // Record the gap element that received the press, then let the slider decide between a click (open) and a drag (scrub).
        pressedGap.current = gap;
      } : undefined}>
      {label && <span className="simple-timeline-gap-label">{label}</span>}
    </span>;
  })}</>, [gaps, from, span, width, onGap, gapRef, markTimeRange, !!onAddTime, !!onRange]); // eslint-disable-line react-hooks/exhaustive-deps
  // Hovering reaches a marker from further away than a press does, so a press beside one still scrubs.
  // A pill opens into its edits: a press zooms to its run, where each has its own dot, and opens nothing. Zoomed in
  // as far as the timeline goes, it opens its first. A marker of one edit opens it.
  const openMark = (mark: MarkLayout) => {
    const first = mark.dots.find(dot => dot.open)?.open;
    if (!isPill(mark) || span <= minSpan * 1.05) return first;
    const t0 = Math.min(...mark.times), t1 = Math.max(...mark.times);
    const pad = Math.max(.5, (t1 - t0) * .15);
    return () => fitRange(Math.max(start, t0 - pad), Math.min(end, t1 + pad));
  };
  const markUnder = (e: PointerEvent<HTMLElement>): { mark?: MarkLayout; open?: () => void } => {
    const box = e.currentTarget.getBoundingClientRect();
    if (!box.width) return {};
    const at = (e.clientX - box.left) / box.width * 100;
    const press = nearestMark(markLayout, at, box.width);
    const on = !!press && Math.abs(press.at - at) * box.width / 100 <= Math.max(press.width / 2 + MARK_GAP, 6);
    return on ? { mark: press, open: openMark(press) } : { mark: press };
  };
  const hoverMark = (e: PointerEvent<HTMLElement>) => {
    if (drag.current || e.pointerType === "touch") return;
    const { mark, open } = markUnder(e);
    setHotMark(mark?.key, !!open);
  };
  // A press on a marker opens its edit, or zooms to a pill's run, instead of starting a scrub.
  const pressMark = (e: PointerEvent<HTMLElement>) => {
    const { open } = markUnder(e);
    if (!open || e.button !== 0 || !e.isPrimary || drag.current) {
      setHotMark(undefined, aimed.current);
      return;
    }
    setHotMark();
    if (marksAnywhere(e)) return;
    e.stopPropagation();
    open();
  };
  const zoomOutBinding = useShortcutsStore(s => s.bindings.zoomOut);
  const zoomInBinding = useShortcutsStore(s => s.bindings.zoomIn);
  const zoomFitBinding = useShortcutsStore(s => s.bindings.zoomFit);
  const wheelZoom = useShortcutsStore(s => s.wheelZoom);
  const zoomOutLabel = formatBinding(zoomOutBinding);
  const zoomInLabel = formatBinding(zoomInBinding);
  const zoomFitLabel = formatBinding(zoomFitBinding);
  // What is in view, in place of a zoom percentage that ran to six digits on a long video: "Fit" for the whole video,
  // otherwise the stretch shown ("12 s", "2:30").
  const zoomPercent = span ? Math.round(total / span * 100) : 100;
  const fitted = !total || !span || span >= total - 1e-6;
  const zoomShown = fitted ? "Fit" : lengthLabel(span);
  const zoomSays = fitted
    ? "Showing the whole video"
    : zoomFitLabel
      ? `Showing ${lengthLabel(span)} of ${lengthLabel(total)} · ${zoomFitLabel} fits`
      : `Showing ${lengthLabel(span)} of ${lengthLabel(total)}`;
  const handleZoomKey = (e: KeyboardEvent) => {
    if (!total || (ignorePageShortcut(e, track.current) && !isModifiedWorkspaceShortcut(e, track.current))) return;
    if (matchesZoomShortcut(e, "zoomIn")) zoomBy(2);
    else if (matchesZoomShortcut(e, "zoomOut")) zoomBy(.5);
    else if (matchesZoomShortcut(e, "zoomFit")) fitRange();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useHotkeys(e => { if (activeShortcuts) handleZoomKey(e); });
  const seek = () => {
    const gesture = drag.current;
    if (!gesture) return;
    gesture.paint = undefined;
    const rect = slider.current!.getBoundingClientRect();
    if (rect.width <= 0) return;
    // Pulled past either end of the timeline, the playhead goes to the video's first or last frame, however far in the
    // view is zoomed, and the view turns to show it there. Before, it stopped at the edge of the stretch in view, and
    // the start of a zoomed-in video couldn't be reached by dragging (#681).
    const x = gesture.x;
    const past = x < rect.left ? "start" : x > rect.left + rect.width ? "end" : undefined;
    if (past) {
      const view = reveal(past === "start" ? start : end);
      gesture.start = view.from;
      gesture.span = view.span;
    }
    let time = past === "start" ? start : past === "end" ? end
      : gesture.start + gesture.span * Math.max(0, Math.min(1, (x - rect.left) / rect.width));
    if (gesture.fine) {
      // Frame by frame, the far side of an edge is the first or last frame, and steps carry on from there.
      if (past) {
        const edgeFrame = past === "start" ? firstFrame : lastFrame;
        const edgeAt = Math.max(0, Math.min(100, (edgeFrame / fps - gesture.start) / gesture.span * 100));
        gesture.fine = { x: gesture.x, frame: edgeFrame, anchorAt: edgeAt };
      }
      const delta = Math.round((gesture.x - gesture.fine.x) / LOUPE_PX_PER_FRAME);
      const frame = Math.max(firstFrame, Math.min(lastFrame, gesture.fine.frame + delta));
      time = frame / fps;
      const at = Math.max(0, Math.min(100, (time - gesture.start) / gesture.span * 100));
      const anchorAt = gesture.fine.anchorAt;
      setLens(previous => previous?.frame === frame && previous.at === at && previous.anchorAt === anchorAt ? previous : { frame, at, anchorAt });
    }
    if (time === gesture.time) return;
    gesture.time = time;
    onSeek(time);
  };
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    const gesture = drag.current;
    if (gesture?.id !== e.pointerId) return;
    if (gesture.gap) {
      const gap = gesture.gap;
      drag.current = null;
      gesture.lifetime.abort();
      if (e.type === "pointerup") {
        setHotGap();
        if (gap.open) gap.open();
        else onGap?.(gap, pressedTimeIn(e.clientX, gap));
      }
      return;
    }
    if (gesture.paint !== undefined) cancelAnimationFrame(gesture.paint);
    if (e.type === "pointerup") gesture.x = e.clientX;
    seek();
    if (e.type === "pointerup" && gesture.time !== undefined) onSelectTime?.(gesture.time);
    // A click away from the marked range moves the playhead and keeps the range, so the editor can play into it and adjust it.
    drag.current = null;
    if (gesture.fine) setLens(undefined);
    gesture.lifetime.abort();
    gesture.finish?.();
  };
  const select = useRef({ onSeek, onSelectTime });
  useLayoutEffect(() => { select.current = { onSeek, onSelectTime }; }, [onSeek, onSelectTime]);
  const selectPosition = useCallback((target: number) => {
    const time = Math.max(start, Math.min(end, target));
    select.current.onSeek(time);
    select.current.onSelectTime?.(time);
  }, [start, end]);
  // Where a marked range's end lands when it comes near: the edges of the open edit, of footage cuts took out, and each marked edit.
  const edges = useMemo(() => rangeEdges(highlight?.band, gaps, marks), [highlight?.band, gaps, marks]);
  // The close-up's strip loads a run of frames per request from the same cache as the filmstrip.
  const sheet = useMemo(() => previewStrip ? { fps: previewStrip.fps, url: (frames: number[]) => stripUrl(previewStrip, frames) } : undefined, [previewStrip]);
  const marking = useRangeSelect({ slider, drag, from, span, start, end, fps, edges, frameAt, sheet, pictureAspect, containerWidth: width, range: picking ? undefined : range, onRange: onRange ?? noRange, onSeek,
    onScrubStart, onPress: selectPosition, onAddTime, beforeGesture: stopZoom, displayClock });
  const cutTrim = useCutTrim({ slider, drag, from, span, start, end, fps, band: highlight?.band, leaving: highlight?.leaving, cutAdjust, nudged, nudgedOf: highlightKey, edges,
    waveform, frameAt, sheet, pictureAspect, containerWidth: width, onSeek, onScrubStart, beforeGesture: stopZoom, displayClock });
  const activeBand = cutTrim.liveBand ?? highlight?.band;
  const liveBandLabel = cutTrim.liveBand && cutAdjust?.bandPrefix
    ? cutTrim.liveBand.end - cutTrim.liveBand.start <= 0.5 / fps ? (cutAdjust.removeLabel ?? "Put back") : `${cutAdjust.bandPrefix} · ${lengthLabel(cutTrim.liveBand.end - cutTrim.liveBand.start)}`
    : highlight?.bandLabel;
  const shownBandText = activeBand && liveBandLabel
    ? bandLabel(liveBandLabel, (Math.min(100, percent(activeBand.end)) - Math.max(0, percent(activeBand.start))) * width / 100) : undefined;
  // The slider runs from the whole video, at its left, to the closest zoom, on a log scale so each step looks the same.
  const zoomRange = total > 0 && minSpan < total ? Math.log(total / minSpan) : 0;
  const zoomValue = zoomRange && shownSpan > 0 ? Math.round(Math.max(0, Math.min(1, Math.log(total / shownSpan) / zoomRange)) * ZOOM_STEPS) : 0;
  const zoomFoot = <div className="timeline-foot">
    <TimelineClock playhead={playhead} start={start} end={end} total={total} displayClock={displayClock} />
    {foot}
    <div className="timeline-zoom-row" role="group" aria-label="Timeline zoom" title={timelineZoomWheelHint(wheelZoom)}>
      <button type="button" className="timeline-zoom-step" aria-label="Zoom out" aria-keyshortcuts={ariaKeyShortcut(zoomOutBinding)} title={zoomOutLabel ? `Zoom out (${zoomOutLabel})` : "Zoom out"}
        disabled={shownSpan >= total} onClick={e => { blurOnPointerClick(e); zoomBy(.5); }}>−</button>
      <input type="range" className="timeline-zoom-slider" aria-label="Zoom" aria-keyshortcuts={ariaKeyShortcut(zoomFitBinding)} title={zoomFitLabel ? `Zoom (${zoomFitLabel} to fit)` : "Zoom"}
        min={0} max={ZOOM_STEPS} step={1} value={zoomValue} disabled={!zoomRange} aria-valuetext={zoomSays}
        style={{ "--zoom-at": `${zoomValue / ZOOM_STEPS * 100}%` } as CSSProperties}
        onChange={e => {
          const next = total / Math.exp(Number(e.currentTarget.value) / ZOOM_STEPS * zoomRange);
          if (next > 0 && span > 0) zoomBy(span / next, undefined, true);
        }}
        // Let go of after a drag, the slider gives Space and ← → back to the player. Reached by Tab, it keeps them.
        onPointerDown={onZoomPress} />
      <button type="button" className="timeline-zoom-step" aria-label="Zoom in" aria-keyshortcuts={zoomInBinding === "+" ? "plus =" : ariaKeyShortcut(zoomInBinding)} title={zoomInLabel ? `Zoom in (${zoomInLabel})` : "Zoom in"}
        disabled={shownSpan <= minSpan} onClick={e => { blurOnPointerClick(e); zoomBy(2); }}>+</button>
      <output className="timeline-zoom-level" data-zoom={zoomPercent} aria-label={zoomSays} title={zoomSays}>{zoomShown}</output>
    </div>
  </div>;

  // Cut/edit edge drags embed their zoomed audio strip inside the compact loupe above the timeline so the timeline waveform and cut edge stay uncovered.
  const waveLens = lens ? { time: lens.frame / fps, at: lens.at } : marking.precise;
  const waveZoomActive = !!waveform && !!waveLens
    && waveformLensLayout({ time: waveLens.time, at: waveLens.at, span, start, end, width, fps }) !== null
    && hasZoomableAudio(waveform, waveLens.time, start, end);
  const sliderClass = `timeline-slider${waveZoomActive ? " is-wave-zoom" : ""}${picking ? " is-picking-range" : ""}`;

  return <div ref={panel} className="timeline-panel" onKeyDown={e => handleZoomKey(e.nativeEvent)}>
    <div ref={track} className={marking.marking || cutTrim.active ? "timeline-track is-marking" : "timeline-track"}><ScrubPreview suspended={!!lens || picking} start={from} duration={span} pictureAspect={pictureAspect} frameAt={frameAt} hoverVideo={hoverVideo} note={addNote || markNote || undefined} pin={addNote ? undefined : waiting?.time} displayClock={displayClock}
      dragHint={fps > 0 && Number.isFinite(fps) ? <><span aria-hidden="true">↑</span> Drag up for frame by frame</> : undefined}>
    <TimelineSlider ref={slider} className={sliderClass} playhead={playhead} start={start} end={end} from={from} span={span}
      width={width} zoomSpace={zoomSpace} drag={drag} skippedRanges={skippedRanges} selection={!picking && range?.fromComposer ? range : undefined} loupe={!!lens} fps={fps} displayClock={displayClock} selectPosition={selectPosition} tabIndex={total ? 0 : -1} aria-disabled={!total}
      aria-label="Position in the video" aria-description={picking ? "Drag to select a range. Press Esc to cancel." : "Drag up from the picture or waveform to scrub one frame at a time."}
      onPointerDownCapture={picking ? e => {
        // Capture before an edit, marker or cut under the pointer can open or move instead.
        if (marking.begin(e, "pick")) {
          e.preventDefault();
          e.stopPropagation();
        }
      } : undefined}
      onContextMenu={onRange ? marking.onContextMenu : undefined}
      onPointerDown={e => {
        const directGap = pressedGap.current;
        pressedGap.current = undefined;
        if (!total || e.button !== 0 || !e.isPrimary || drag.current) return;
        const box = e.currentTarget.getBoundingClientRect();
        const ruler = e.currentTarget.querySelector<HTMLElement>(".timeline-lanes")?.offsetTop ?? 0;
        const onRuler = !!(e.target as Element).closest(".timeline-range-zone") || (ruler > 0 && box.height > 0 && e.clientY - box.top < ruler);
        // A plain drag on the playhead scrubs, even where it overlaps the ruler. The modifier still marks anywhere.
        const addTime = marksAnywhere(e);
        if (onRange && (addTime || (onRuler && !grabsPlayhead(e.currentTarget, e.clientX, e.clientY)))
            && marking.begin(e, addTime ? "addTime" : "seek")) return;
        const hitGap = !onRuler && interactiveGaps.length
          ? (box.width > 0 ? gapAt(interactiveGaps, from, span, box.width, e.clientX - box.left) : undefined) ?? directGap : undefined;
        if (hitGap?.skipped && onGap && (!hitGap.open || hitGap.call)) {
          onGap(hitGap, pressedTimeIn(e.clientX, hitGap));
          return;
        }
        if (hitGap && (hitGap.open || onGap)) {
          // As any press does, it holds the view where it is: a drag from here scrubs against the stretch it shows.
          stopZoom();
          e.currentTarget.setPointerCapture(e.pointerId);
          const lifetime = new AbortController();
          drag.current = { id: e.pointerId, start: from, span, x: e.clientX, x0: e.clientX, y0: e.clientY, lifetime, gap: hitGap };
          return;
        }
        stopZoom();
        e.currentTarget.setPointerCapture(e.pointerId);
        const lifetime = new AbortController();
        drag.current = { id: e.pointerId, start: from, span, x: e.clientX, x0: e.clientX, y0: e.clientY, lifetime, finish: onScrubStart?.(lifetime.signal) };
        seek();
      }}
      onPointerMove={e => {
        const gesture = drag.current;
        if (!gesture) {
          if (e.pointerType !== "touch" && interactiveGaps.length) {
            const box = e.currentTarget.getBoundingClientRect();
            const ruler = e.currentTarget.querySelector<HTMLElement>(".timeline-lanes")?.offsetTop ?? 0;
            const onRuler = !!(e.target as Element).closest(".timeline-range-zone") || (ruler > 0 && box.height > 0 && e.clientY - box.top < ruler);
            const onLiveBand = !!(e.target as Element).closest(".simple-timeline-band.is-live");
            const onCutHandle = !!(e.target as Element).closest(".timeline-cut-handle");
            const hit = !onRuler && !onLiveBand && !onCutHandle && !aimed.current && box.width > 0 ? gapAt(interactiveGaps, from, span, box.width, e.clientX - box.left) : undefined;
            const key = hit ? `${hit.start}/${hit.end}` : undefined;
            setHotGap(key);
          } else setHotGap();
          return;
        }
        if (gesture.id !== e.pointerId) return;
        if (gesture.gap) {
          if (Math.abs(e.clientX - gesture.x0) <= 3 && Math.abs(e.clientY - gesture.y0) <= 3) return;
          gesture.gap = undefined;
          setHotGap();
          stopZoom();
          gesture.finish = onScrubStart?.(gesture.lifetime.signal);
          gesture.x = e.clientX;
          seek();
        }
        if (!gesture.fine && gesture.y0 - e.clientY >= 24 && gesture.time !== undefined && fps > 0 && Number.isFinite(fps)) {
          // Enter at the last coarse position. Movement from here is relative, independent of the timeline zoom.
          const anchorAt = Math.max(0, Math.min(100, (gesture.time - gesture.start) / gesture.span * 100));
          gesture.fine = { x: e.clientX, frame: Math.round(gesture.time * fps), anchorAt };
        } else if (gesture.fine && gesture.y0 - e.clientY < 12) {
          // Dragged back down, it's a normal scrub again: the loupe closes and the playhead follows the pointer.
          // Leaving below the 24 px that opened it keeps a hand wavering at the line from flicking between the two.
          gesture.fine = undefined;
          setLens(undefined);
        }
        gesture.x = e.clientX;
        gesture.paint ??= requestAnimationFrame(seek);
      }}
      onPointerLeave={() => setHotGap()}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      <TimelineRuler start={from} duration={span} width={width} endInset={zoomSpace} displayClock={displayClock} />
      {onRange && total > 0 && !picking && <div aria-hidden="true" className="timeline-range-zone"
        title={range ? "Drag to mark a new range · double-click to clear" : onAddTime ? `Drag to mark a range for your message (or ${modifierLabel(markTimeRange)} + drag anywhere)` : "Drag to mark a range for your message"}
        onDoubleClick={e => {
          if (!range) return;
          e.stopPropagation();
          onRange(undefined);
        }} />}
      {!!activity?.length && <TimelineActivity cues={activity} trackWidth={width} view={{ start: from, end: to }}
        interacting={scrubbing || picking || marking.marking || cutTrim.active || !!lens || !!target
          || samples.from !== from || samples.span !== span} />}
      <div className="timeline-lanes">
        <MediaLanes start={samples.from} duration={samples.span} visibleStart={from} visibleSpan={span}
          pictureAspect={pictureAspect} frameAt={frameAt} preview={previewStrip} waveform={waveform} />
      </div>
      {activeBand && (activeBand.end > activeBand.start
        // Panned or zoomed out of view, the band draws nothing: clamped to the edge it would leave a sliver that reads as a mark there.
        ? activeBand.end > from && activeBand.start < to &&
          // Pointer only: the keyboard reaches Before with \.
          <span aria-hidden="true" className={`simple-timeline-band${highlight?.tone ? ` is-${highlight.tone}` : ""}${highlight?.undecided ? " is-proposed" : ""}${onBand && !highlight?.leaving ? " is-live" : ""}${aimLit ? " is-lit" : ""}${highlight?.leaving ? " is-leaving" : ""}${cutTrim.active ? " is-trimming" : ""}`} style={{ left: `${Math.min(100, Math.max(0, percent(activeBand.start)))}%`,
            width: `${Math.max(0, Math.min(100, percent(activeBand.end)) - Math.max(0, percent(activeBand.start)))}%` }}
            onPointerDown={onBand ? e => {
              if (e.button !== 0 || !e.isPrimary || drag.current || marksAnywhere(e)) return;
              // The playing side steps over this footage, so a click goes to the caller instead of starting a scrub.
              e.stopPropagation();
              onBand(pressedTimeIn(e.clientX, activeBand));
            } : undefined}>
            {(shownBandText ?? bandText) && <span>{shownBandText ?? bandText}</span>}</span>
        : activeBand.start >= from && activeBand.start <= to &&
          <span aria-hidden="true" className={`simple-timeline-cut${highlight?.tone ? ` is-${highlight.tone}` : ""}${highlight?.undecided ? " is-proposed" : ""}${highlight?.leaving ? " is-leaving" : ""}`} style={{ left: `${percent(activeBand.start)}%` }}>
            {liveBandLabel && <span>{liveBandLabel}</span>}</span>)}
      {gapNodes}
      {markLayout.length > 0 && <div ref={markLayer} aria-hidden="true" className="simple-timeline-hover"
        onPointerMove={hoverMark} onPointerLeave={() => setHotMark()} onPointerDown={pressMark} />}
      {markNodes}
      {!range && !marking.marking && typedTimes?.filter(time => time >= from && time <= to).map(time =>
        <span key={time} className="timeline-message-time" aria-hidden="true" data-time={time} style={{ left: `${percent(time)}%` }} />)}
      {cutTrim.layer}
      {marking.layer}
      {waveZoomActive && waveform && waveLens && <WaveformZoomLens waveform={waveform} time={waveLens.time} at={waveLens.at}
        span={span} start={start} end={end} width={width} fps={fps} />}
      {lens && <FloatingScrubLoupe lens={lens} first={firstFrame} last={lastFrame} fps={fps} edges={edges}
        frameAt={frameAt} sheet={sheet} pictureAspect={pictureAspect} containerWidth={width} displayClock={displayClock} />}
    </TimelineSlider>
  </ScrubPreview>
    {picking && !marking.marking && <span className="timeline-range-guide" role="status">
      <Icon name="range" size={15} />Drag to select a range<kbd>Esc</kbd>
    </span>}
  </div>
  {zoomFoot}
  </div>;
}
