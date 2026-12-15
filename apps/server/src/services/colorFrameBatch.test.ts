import { expect, it, vi } from "vitest";
import { emptyTimeline, type Timeline } from "@scarlet/timeline";
import { AnalysisCache } from "./analysisCache.js";
import { colorFrameBatch } from "./colorFrameBatch.js";

const pictures = ["a", "b", "a", "c"].map(key => ({ key, timeline: emptyTimeline(key) }));
const bytes = (cuts: Timeline[]) => cuts.map(c => Buffer.from(c.projectId));

it("leaves a shared decode running for a second reader when the first leaves", async () => {
  const cache = new AnalysisCache<Buffer>(b => b.length, 4096, Infinity);
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const first = new AbortController();
  const render = vi.fn(async (cuts: Timeline[], signal: AbortSignal) => {
    await done;
    signal.throwIfAborted();
    return bytes(cuts);
  });
  const one = colorFrameBatch(cache, pictures, first.signal, render);
  const two = colorFrameBatch(cache, [pictures[1]!], new AbortController().signal, render);
  await Promise.resolve();
  first.abort();
  finish();
  await expect(one).rejects.toThrow();
  await expect(two).resolves.toEqual([Buffer.from("b")]);
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0]![0].map(c => c.projectId)).toEqual(["a", "b", "c"]);
});

it("cancels the decoder after every reader leaves and retries incomplete pictures", async () => {
  const cache = new AnalysisCache<Buffer>(b => b.length, 4096, Infinity);
  const controller = new AbortController();
  const aborted = vi.fn();
  const first = colorFrameBatch(cache, pictures, controller.signal, (_cuts, signal) =>
    new Promise<Buffer[]>((_, reject) => signal.addEventListener("abort", () => { aborted(); reject(signal.reason); })));
  await Promise.resolve();
  controller.abort();
  await expect(first).rejects.toThrow();
  expect(aborted).toHaveBeenCalledOnce();
  const { signal } = new AbortController();
  await expect(colorFrameBatch(cache, pictures, signal, async () => [])).rejects.toThrow("Missing color comparison");
  await expect(colorFrameBatch(cache, pictures, signal, async cuts => bytes(cuts))).resolves.toEqual(bytes(pictures.map(p => p.timeline)));
});

it("keeps independent groups ordered even when admission is serial", async () => {
  const cache = new AnalysisCache<Buffer>(b => b.length, 4096, 1);
  const render = vi.fn(async (cuts: Timeline[]) => bytes(cuts));
  expect(await colorFrameBatch(cache, pictures, new AbortController().signal, render)).toEqual(bytes(pictures.map(p => p.timeline)));
  expect(render).toHaveBeenCalledTimes(3);
});

it("keeps a shared original when an incompatible look fails its individual render", async () => {
  const cache = new AnalysisCache<Buffer>(b => b.length, 4096, Infinity);
  const render = vi.fn(async (cuts: Timeline[]) => {
    if (cuts.length > 1) return;
    if (cuts[0]!.projectId === "b") throw new Error("Bad look");
    return bytes(cuts);
  });
  const { signal } = new AbortController();
  const both = colorFrameBatch(cache, pictures.slice(0, 2), signal, render);
  const baseline = colorFrameBatch(cache, pictures.slice(0, 1), signal, render);
  await expect(both).rejects.toThrow("Bad look");
  await expect(baseline).resolves.toEqual([Buffer.from("a")]);
  expect(render).toHaveBeenCalledTimes(3);
});
