import { expect, it } from "vitest";
import { renderBatch } from "./segmentUtils.js";

it("finishes the items under way once told to stop, starts no more, and then says it stopped", async () => {
  const stop = new AbortController();
  const started: number[] = [], finished: number[] = [];
  const release: Array<() => void> = [];
  const batch = renderBatch(6, 2, undefined, async index => {
    started.push(index);
    await new Promise<void>(resolve => release.push(resolve));
    finished.push(index);
  }, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  expect(started).toEqual([0, 1]);
  stop.abort(new Error("let go"));
  for (const go of release.splice(0)) go();
  await expect(batch).rejects.toThrow("let go");
  expect(finished).toEqual([0, 1]);
  expect(started).toEqual([0, 1]);
});

it("completes normally when every item was done before the stop", async () => {
  const stop = new AbortController();
  await renderBatch(2, 2, undefined, async () => {}, stop.signal);
  stop.abort();
});

it("lets an item that sees the stop before it begins end quietly beside the others", async () => {
  const stop = new AbortController();
  const finished: number[] = [];
  let go!: () => void;
  const batch = renderBatch(3, 2, undefined, async index => {
    if (index === 0) { await new Promise<void>(resolve => { go = resolve; }); finished.push(0); return; }
    stop.abort(new Error("let go"));
    stop.signal.throwIfAborted();
  }, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  go();
  await expect(batch).rejects.toThrow("let go");
  expect(finished).toEqual([0]);
});
