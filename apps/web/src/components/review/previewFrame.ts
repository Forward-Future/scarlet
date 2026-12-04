import { useEffect, useState } from "react";

/**
 * WebKit keeps loading detached images, even after removing their src. Six obsolete cut frames
 * held every connection for 66 seconds on the way back to Projects. Own the request so leaving
 * the editor or replacing a frame gives its connection back immediately.
 */
export async function fetchFrame(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error("Unavailable preview frame");
  const blob = await response.blob();
  signal.throwIfAborted();
  return blob;
}

/** A cut frame for an image element. Other sources (including the demo's pictures) load normally. */
export function useCutFrame(src: string | undefined) {
  const cut = src && /\/versions\/[^/]+\/frame\?/.test(src) ? src : undefined;
  const [frame, setFrame] = useState<{ src: string; url: string }>();
  useEffect(() => {
    setFrame(undefined);
    if (!cut) return;
    const request = new AbortController();
    let url: string | undefined;
    void fetchFrame(cut, request.signal).then(blob => {
      if (request.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setFrame({ src: cut, url });
    }).catch(() => {
      // Let the image's normal error handler settle the slot without another network request.
      if (!request.signal.aborted) setFrame({ src: cut, url: "data:," });
    });
    return () => {
      request.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [cut]);
  if (!cut) return src;
  return frame?.src === cut ? frame.url : undefined;
}
