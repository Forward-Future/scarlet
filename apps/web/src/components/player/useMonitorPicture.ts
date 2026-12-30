import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { usePlayerStore } from "../../stores/player";
import { useCutFrame } from "../review/previewFrame";
import type { ProjectTabState } from "../../stores/projectTabCache";

type Monitor = RefObject<HTMLDivElement | null>;
const isParked = (video: HTMLVideoElement) => !!video.closest("[hidden], [data-parked]");
export const decoded = (video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0 && !video.seeking;
export function activeVideos(root: HTMLElement | null) {
  return root ? [...root.querySelectorAll("video")].filter(v => !isParked(v)) : [];
}

/** Keep only the pixels. The outgoing decoder and its file can be released immediately. */
function captureFrame(video: HTMLVideoElement | undefined, target?: HTMLCanvasElement) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
  const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  const canvas = target ?? document.createElement("canvas");
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas;
  } catch { return; }
}

// WebKit can detach the native picture just before navigation. Keep a paused frame
// behind it, but never let a differently rounded still peek out under moving video.
export function useVideoUnderlay(video: RefObject<HTMLVideoElement | null>, parked: boolean) {
  const underlay = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const el = video.current;
    const canvas = underlay.current;
    if (!el || !canvas || parked || !el.closest(".watch-monitor")) return;
    let time: number | undefined;
    const hide = () => { canvas.hidden = true; time = undefined; };
    const paint = () => {
      if (!el.paused || !decoded(el) || isParked(el)) return hide();
      if (time === el.currentTime) return;
      if (!captureFrame(el, canvas)) return hide();
      time = el.currentTime;
      canvas.hidden = false;
    };
    const hideEvents = ["play", "playing", "seeking", "emptied", "error"];
    const paintEvents = ["loadeddata", "seeked", "pause"];
    for (const event of hideEvents) el.addEventListener(event, hide);
    for (const event of paintEvents) el.addEventListener(event, paint);
    paint();
    return () => {
      hide();
      for (const event of hideEvents) el.removeEventListener(event, hide);
      for (const event of paintEvents) el.removeEventListener(event, paint);
    };
  }, [video, parked]);
  return underlay;
}

// A trip to Settings unmounts the monitor. Remember one picture in this window, only for that same
// computer, project, version, format and position. Never save a Before comparison as the working cut.
let previous: ProjectTabState["picture"];

export function useReturnPicture(monitor: Monitor, key: string | undefined, fps: number, bookmarkTime: number | string | null | undefined,
  tab?: ProjectTabState) {
  const latest = useRef(key);
  useLayoutEffect(() => { latest.current = key; }, [key]);
  useLayoutEffect(() => {
    const root = monitor.current;
    return () => {
      const video = activeVideos(root).find(decoded);
      const frame = latest.current && video && captureFrame(video);
      previous = frame && latest.current && video ? { key: latest.current, time: video.currentTime, frame } : undefined;
      // A rapid second switch can happen before the decoder has a frame. Keep the
      // tab's last good picture in that case. Its key and time must still match below.
      if (tab && previous) tab.picture = previous;
    };
  }, [monitor, tab]);
  const [saved] = useState(() => {
    const time = Number(bookmarkTime ?? usePlayerStore.getState().time);
    const picture = tab?.picture ?? previous;
    return key && picture?.key === key && Math.abs(picture.time - time) < 0.5 / fps ? picture.frame : undefined;
  });
  return saved;
}

// Stream disposal clears src and calls load() synchronously, before a queued pause event could save its image.
const releasing = "scarlet:releasing-picture";
export function holdBeforeRelease(video: HTMLVideoElement) {
  if (!isParked(video) && decoded(video)) video.dispatchEvent(new Event(releasing));
}

type Picture = HTMLCanvasElement | HTMLImageElement | string;

/** The exact frame at the playhead, for a monitor that opens with no earlier picture to hold. */
export interface OpeningStill { src: string; url: string; image: HTMLImageElement }

/**
 * The project the app starts on has no last picture, so its monitor stayed black until the file could draw. The
 * first player's own still can't cover that: it is given up when the finished file takes over. Ask here, where the
 * swap doesn't cancel it. The address names the version, format and frame, and a still is only returned while it is
 * the one wanted, so it can't show another moment. It ends with the first real picture, a failure, or a moved playhead.
 */
export function useOpeningStill(monitor: Monitor, disabled: boolean, initial: Picture | undefined, resolve: () => string | undefined) {
  const [over, setOver] = useState(!!initial);
  const wanted = usePlayerStore(s => over || disabled || s.scrubGesture ? undefined : resolve());
  const url = useCutFrame(wanted);
  const [still, setStill] = useState<OpeningStill>();
  useEffect(() => {
    // A still that failed is an empty address: the ordinary wait goes on as if there were none.
    if (!wanted || !url || url === "data:,") return;
    const image = new Image();
    image.alt = "";
    image.draggable = false;
    image.onload = () => setStill({ src: wanted, url, image });
    image.src = url;
    return () => { image.onload = null; };
  }, [wanted, url]);
  useEffect(() => { if (still && still.src !== wanted) setOver(true); }, [still, wanted]);
  useEffect(() => {
    const root = monitor.current;
    if (over || !root) return;
    const check = () => {
      if (activeVideos(root).some(v => decoded(v) || v.error || v.hasAttribute("data-picture-failed"))) setOver(true);
    };
    const events = ["loadeddata", "playing", "canplay", "seeked", "error"];
    for (const name of events) root.addEventListener(name, check, true);
    check();
    return () => { for (const name of events) root.removeEventListener(name, check, true); };
  }, [monitor, over]);
  return still && still.src === wanted ? still : undefined;
}

/**
 * A file can be swapped without a selection change when a cache finishes. Observe the actual decoder
 * independently of the loading card's delay. A paused stream may provide just a poster until Play.
 */
export function useMonitorPicture(monitor: Monitor, opening: boolean, disabled: boolean, initial?: Picture) {
  const [cover, setCover] = useState<Picture | undefined>(initial);
  const last = useRef<Picture | undefined>(initial);
  const sync = useRef<(() => void) | undefined>(undefined);
  const openingRef = useRef(opening);
  openingRef.current = opening;
  useEffect(() => {
    const root = monitor.current;
    if (!root) return;
    let current: HTMLVideoElement | undefined;
    let poster: HTMLImageElement | undefined;
    const clearPoster = () => {
      if (poster) poster.onload = null;
      poster = undefined;
    };
    const update = () => {
      const videos = activeVideos(root);
      const next = videos[0];
      const switched = next !== current;
      if (switched) {
        last.current = captureFrame(current) ?? last.current;
        current = next;
        clearPoster();
      }
      if (next?.error || next?.hasAttribute("data-picture-failed") || videos.some(decoded)) {
        clearPoster();
        setCover(undefined);
        return;
      }
      // The shortcut renders before the seeking event can capture the current picture.
      // Leave this video's picture (or its initial cover) in place, never an older pause.
      if (!switched && next?.seeking) return;
      if (next?.poster && next.poster !== poster?.src) {
        clearPoster();
        const image = new Image();
        poster = image;
        image.onload = () => {
          if (current !== next || next.poster !== image.src || decoded(next)) return;
          last.current = image;
          setCover(undefined);
        };
        image.src = next.poster;
      }
      const showingPoster = !!poster && poster === last.current;
      setCover(!showingPoster && (next || openingRef.current) ? last.current : undefined);
    };
    const capture = (event: Event) => {
      const video = event.target;
      if (video instanceof HTMLVideoElement && !isParked(video)) last.current = captureFrame(video) ?? last.current;
    };
    const readyEvents = ["loadeddata", "playing", "canplay", "seeked", "error"];
    const captureEvents = ["pause", "seeking", "waiting", releasing];
    const observer = new MutationObserver(update);
    observer.observe(root, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["hidden", "data-parked", "poster", "data-picture-failed"] });
    for (const name of readyEvents) root.addEventListener(name, update, true);
    for (const name of captureEvents) root.addEventListener(name, capture, true);
    sync.current = update;
    update();
    return () => {
      sync.current = undefined;
      observer.disconnect();
      clearPoster();
      for (const name of readyEvents) root.removeEventListener(name, update, true);
      for (const name of captureEvents) root.removeEventListener(name, capture, true);
    };
  }, [monitor]);

  // Run before paint too, including an instant switch to a decoder that has already been warmed.
  useLayoutEffect(() => { sync.current?.(); });
  return disabled ? undefined : cover;
}
