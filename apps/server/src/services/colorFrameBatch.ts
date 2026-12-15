import type { Timeline } from "@scarlet/timeline";
import type { AnalysisCache } from "./analysisCache.js";

interface MissingPicture {
  timeline: Timeline;
  active: AbortSignal;
}

/** Collect only same-moment cache misses. A concurrent reader may still want a frame after
 * the request that started the batch has gone away. Stop the decoder when all readers leave. */
export function colorFrameBatch(
  cache: AnalysisCache<Buffer>, items: { key?: string; timeline: Timeline }[], signal: AbortSignal,
  render: (cuts: Timeline[], signal: AbortSignal) => Promise<Buffer[] | undefined>,
) {
  let queued: { missing: MissingPicture[]; result: Promise<Buffer[] | undefined> } | undefined;
  async function draw(missing: MissingPicture[]) {
    // Start together after the current group of cache lookups. Later admissions start a fresh group.
    await Promise.resolve();
    queued = undefined;
    const stop = new AbortController();
    const check = () => { if (missing.every(m => m.active.aborted)) stop.abort(); };
    const sources = new Set(missing.map(m => m.active));
    for (const active of sources) active.addEventListener("abort", check, { once: true });
    try {
      check();
      stop.signal.throwIfAborted();
      const images = await render(missing.map(m => m.timeline), stop.signal);
      if (images && images.length !== missing.length) throw new Error("Missing color comparison pictures.");
      return images;
    } finally {
      for (const active of sources) active.removeEventListener("abort", check);
    }
  }
  return Promise.all(items.map(({ key, timeline }) => {
    const join = (active: AbortSignal) => {
      if (!queued) {
        const missing: MissingPicture[] = [];
        queued = { missing, result: draw(missing) };
      }
      const index = queued.missing.push({ timeline, active }) - 1;
      return queued.result.then(async pictures => {
        if (pictures) return pictures[index]!;
        // The graphs could not share a decode. Retry each key with its own readers so a
        // broken look never rejects a valid original shared with another request.
        active.throwIfAborted();
        const single = await render([timeline], active);
        if (single?.length !== 1) throw new Error("Missing color comparison picture.");
        return single[0]!;
      });
    };
    return key ? cache.get(key, join, { signal }) : join(signal);
  }));
}
