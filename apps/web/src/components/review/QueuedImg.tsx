import { useNearView } from "../../lib/useNearView";
import { useCutFrame } from "./previewFrame";
import { useCallback, useEffect, useRef, useState, type ImgHTMLAttributes } from "react";

// The window reaches the engine over at most six connections, and an image holds one until its picture arrives.
// While a pass keeps the engine's picture lane busy a filmstrip still can take a minute, so a strip of twenty
// would hold all six and an opened edit's timeline, waveform and playback would wait behind it. Stills take
// turns on two of them; the rest stay free for everything else.
export const STILL_CONNECTIONS = 2;

let loading = 0;
const waiting: Array<() => void> = [];

function next() {
  while (loading < STILL_CONNECTIONS && waiting.length) {
    loading++;
    waiting.shift()!();
  }
}

/** Also used by the silent frames a project card preloads while hovered. */
export function takeStillTurn(begin: () => void) {
  let state: "waiting" | "loading" | "done" = "waiting";
  const start = () => { state = "loading"; begin(); };
  waiting.push(start);
  next();
  return () => {
    if (state === "done") return;
    if (state === "waiting") waiting.splice(waiting.indexOf(start), 1);
    else loading--;
    state = "done";
    next();
  };
}

/**
 * Waits for a turn, then gives the still back. Releases its turn once it loads, fails or unmounts.
 * `attach` is the ref of every image that shows it. A turn given up while its picture is still on the way drops
 * the request too: an image taken off the page goes on loading, so each edit opened or closed during a pass left
 * its minute-long stills holding connections nobody counted, until all six were theirs and the video's own
 * request waited behind them (75 s on "Loading clip…" in an editor's log, 2026-11-29).
 */
export function useStillTurn(src: string | undefined) {
  const [shown, setShown] = useState<string>();
  const release = useRef<() => void>(() => {});
  const images = useRef(new Set<HTMLImageElement>());
  const attach = useCallback((image: HTMLImageElement | null) => {
    if (!image) return;
    const attached = images.current;
    attached.add(image);
    return () => {
      attached.delete(image);
      if (!image.complete) image.removeAttribute("src");
    };
  }, []);
  useEffect(() => {
    setShown(undefined);
    if (!src) return;
    let started = false;
    const done = takeStillTurn(() => { started = true; setShown(src); });
    release.current = () => { started = false; done(); };
    return () => {
      if (started) for (const image of images.current) if (!image.complete) image.removeAttribute("src");
      done();
    };
  }, [src]);
  return [shown === src ? shown : undefined, () => release.current(), attach] as const;
}

/** An image whose request waits for one of the stills' connections. It keeps its place in the layout meanwhile. */
export function QueuedImg({ src, onLoad, onError, ...props }: ImgHTMLAttributes<HTMLImageElement> & { src?: string }) {
  const [shown, release, attach] = useStillTurn(src);
  const frame = useCutFrame(shown);
  return <img {...props} ref={attach} src={frame}
    onLoad={e => { release(); onLoad?.(e); }}
    onError={e => { release(); onError?.(e); }} />;
}

/** Only nearby posters enter the still queue. Native lazy loading could hold a
 * turn forever off screen. Own the fetch so unmounting also drops the socket. */
export function ProjectPoster({ src, onLoad, onError, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const image = useRef<HTMLImageElement>(null);
  const near = useNearView(image, ".project-grid, .project-tabs");
  const [shown, release] = useStillTurn(near ? src : undefined);
  const frame = useCutFrame(shown, true);
  return <img {...props} ref={image} src={frame}
    onLoad={e => { release(); onLoad?.(e); }}
    onError={e => { release(); onError?.(e); }} />;
}
