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
  const attach = useCallback((image: HTMLImageElement | null) => { if (image) images.current.add(image); }, []);
  useEffect(() => {
    setShown(undefined);
    if (!src) return;
    let state: "waiting" | "loading" | "done" = "waiting";
    const start = () => { state = "loading"; setShown(src); };
    const done = () => {
      if (state === "waiting") waiting.splice(waiting.indexOf(start), 1);
      else if (state === "loading") { loading--; next(); }
      state = "done";
    };
    release.current = done;
    waiting.push(start);
    next();
    return () => {
      if (state === "loading") for (const image of images.current) if (!image.complete) image.removeAttribute("src");
      done();
    };
  }, [src]);
  return [shown, () => release.current(), attach] as const;
}

/** An image whose request waits for one of the stills' connections. It keeps its place in the layout meanwhile. */
export function QueuedImg({ src, onLoad, onError, ...props }: ImgHTMLAttributes<HTMLImageElement> & { src?: string }) {
  const [shown, release, attach] = useStillTurn(src);
  const frame = useCutFrame(shown);
  return <img {...props} ref={attach} src={frame}
    onLoad={e => { release(); onLoad?.(e); }}
    onError={e => { release(); onError?.(e); }} />;
}
